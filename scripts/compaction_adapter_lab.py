"""合成压缩样例的离线 LoRA 实验；不读取用户会话或自动切换生产模型。"""

import argparse
import hashlib
import json
import os
import time
from pathlib import Path

MODEL_ID = "Qwen/Qwen2.5-0.5B-Instruct"
MODEL_REVISION = "7ae557604adf67be50417f59c2c2f167def9a775"
DATASET = Path("logs/tmp/compaction-training-v1.jsonl")
DATASET_SHA256 = "fcab9dc90878438de1ce62b65abc6c371a8a462cdf72a315b6b8a334062408a5"
ARTIFACTS = Path("logs/tmp/compaction-adapter-v1")


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def load_rows(path: Path) -> list[dict]:
    if sha256(path) != DATASET_SHA256:
        raise ValueError("只接受已核验的合成数据集")
    rows = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line]
    ids = [row["groupId"] for row in rows]
    if len(ids) != len(set(ids)) or len(rows) < 100:
        raise ValueError("样例组重复或不足 100 条")
    for row in rows:
        if row["split"] not in {"train", "validation", "holdout"}:
            raise ValueError("未知样例分组")
        if not all(isinstance(row[key], str) and row[key] for key in ("prompt", "target", "required", "forbidden")):
            raise ValueError("样例字段缺失")
    if sum(row["split"] == "holdout" for row in rows) < 30:
        raise ValueError("冻结留出集不足 30 条")
    return rows


def revoked_groups() -> set[str]:
    path = ARTIFACTS / "revocations.json"
    if not path.exists():
        return set()
    return set(json.loads(path.read_text(encoding="utf-8"))["groups"])


def active_rows(path: Path) -> list[dict]:
    rows = [row for row in load_rows(path) if row["groupId"] not in revoked_groups()]
    if sum(row["split"] == "holdout" for row in rows) < 30:
        raise ValueError("撤回后冻结留出集不足 30 条")
    return rows


def active_hash(rows: list[dict]) -> str:
    encoded = json.dumps(rows, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def prompt_messages(row: dict) -> list[dict]:
    return [
        {"role": "system", "content": "你是小说写作会话摘要器。只保留原文可证实的章节、人物、限制和授权。不得捏造事实。"},
        {"role": "user", "content": row["prompt"]},
    ]


def save_json(path: Path, value: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(temporary, path)


def preview(rows: list[dict], path: Path) -> None:
    # 训练只采用显式生成的合成数据；预览仅输出计数和散列，不暴露原文。
    counts = {split: sum(row["split"] == split for row in rows) for split in ("train", "validation", "holdout")}
    report = {"datasetSha256": sha256(path), "groups": len(rows), "counts": counts,
              "model": MODEL_ID, "modelRevision": MODEL_REVISION,
              "source": "synthetic-only", "estimatedPaidUsd": 0}
    save_json(ARTIFACTS / "preview.json", report)
    print(json.dumps(report, ensure_ascii=False))


def load_model(adapter: bool):
    import torch
    from transformers import AutoModelForCausalLM, AutoTokenizer

    tokenizer = AutoTokenizer.from_pretrained(MODEL_ID, revision=MODEL_REVISION, trust_remote_code=False)
    model = AutoModelForCausalLM.from_pretrained(
        MODEL_ID, revision=MODEL_REVISION, dtype=torch.bfloat16 if torch.cuda.is_available() else torch.float32,
        device_map="auto", trust_remote_code=False,
    )
    if adapter:
        from peft import PeftModel
        model = PeftModel.from_pretrained(model, ARTIFACTS / "adapter", is_trainable=False)
    model.eval()
    return model, tokenizer


def generate(model, tokenizer, row: dict) -> str:
    import torch

    rendered = tokenizer.apply_chat_template(prompt_messages(row), tokenize=False, add_generation_prompt=True)
    encoded = tokenizer(rendered, return_tensors="pt").to(model.device)
    with torch.inference_mode():
        output = model.generate(**encoded, max_new_tokens=96, do_sample=False, pad_token_id=tokenizer.eos_token_id)
    return tokenizer.decode(output[0][encoded["input_ids"].shape[1]:], skip_special_tokens=True).strip()


def train(rows: list[dict], path: Path) -> None:
    import torch
    from peft import LoraConfig, get_peft_model
    from transformers import AutoModelForCausalLM, AutoTokenizer, Trainer, TrainingArguments

    if not torch.cuda.is_available():
        raise RuntimeError("本地训练要求 CUDA；保留生产基线")
    tokenizer = AutoTokenizer.from_pretrained(MODEL_ID, revision=MODEL_REVISION, trust_remote_code=False)
    model = AutoModelForCausalLM.from_pretrained(MODEL_ID, revision=MODEL_REVISION, dtype=torch.bfloat16, trust_remote_code=False)
    model.config.use_cache = False
    model = get_peft_model(model, LoraConfig(r=8, lora_alpha=16, lora_dropout=0.05,
                                             target_modules=["q_proj", "v_proj"], task_type="CAUSAL_LM"))

    class Examples(torch.utils.data.Dataset):
        def __init__(self, items):
            self.items = items

        def __len__(self):
            return len(self.items)

        def __getitem__(self, index):
            row = self.items[index]
            prefix = tokenizer.apply_chat_template(prompt_messages(row), tokenize=False, add_generation_prompt=True)
            full = prefix + row["target"] + tokenizer.eos_token
            encoded = tokenizer(full, truncation=True, max_length=384)
            prompt_length = len(tokenizer(prefix, add_special_tokens=False)["input_ids"])
            labels = encoded["input_ids"].copy()
            labels[:prompt_length] = [-100] * min(prompt_length, len(labels))
            return {"input_ids": encoded["input_ids"], "attention_mask": encoded["attention_mask"], "labels": labels}

    def collate(batch):
        length = max(len(item["input_ids"]) for item in batch)
        return {key: torch.tensor([item[key] + [(-100 if key == "labels" else tokenizer.pad_token_id if key == "input_ids" else 0)] *
                                   (length - len(item[key])) for item in batch]) for key in ("input_ids", "attention_mask", "labels")}

    started = time.monotonic()
    before = torch.cuda.max_memory_allocated()
    args = TrainingArguments(output_dir=str(ARTIFACTS / "checkpoints"), num_train_epochs=1,
                             per_device_train_batch_size=1, gradient_accumulation_steps=4,
                             learning_rate=2e-4, logging_steps=5, save_strategy="no", report_to="none",
                             bf16=True, dataloader_num_workers=0)
    trainer = Trainer(model=model, args=args, train_dataset=Examples([r for r in rows if r["split"] == "train"]), data_collator=collate)
    result = trainer.train()
    adapter_path = ARTIFACTS / "adapter"
    model.save_pretrained(adapter_path, safe_serialization=True)
    tokenizer.save_pretrained(adapter_path)
    manifest = {"status": "candidate", "model": MODEL_ID, "modelRevision": MODEL_REVISION,
                "adapterSha256": sha256(adapter_path / "adapter_model.safetensors"), "datasetSha256": sha256(path),
                "activeDatasetSha256": active_hash(rows),
                "trainGroups": sum(r["split"] == "train" for r in rows), "epochs": 1,
                "loss": result.training_loss, "elapsedSeconds": round(time.monotonic() - started, 2),
                "peakAllocatedMiB": round((torch.cuda.max_memory_allocated() - before) / 2**20, 1),
                "device": torch.cuda.get_device_name(), "estimatedPaidUsd": 0,
                "sourceGroups": [r["groupId"] for r in rows if r["split"] == "train"]}
    save_json(ARTIFACTS / "manifest.json", manifest)
    print(json.dumps({key: value for key, value in manifest.items() if key != "sourceGroups"}, ensure_ascii=False))


def evaluate(rows: list[dict], path: Path) -> None:
    manifest_path = ARTIFACTS / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest["status"] == "revoked" or manifest["datasetSha256"] != sha256(path) or manifest.get("activeDatasetSha256") != active_hash(rows):
        raise ValueError("适配器已撤回或数据版本不符")
    subset = [r for r in rows if r["split"] == "holdout"]
    if any(r["groupId"] in manifest["sourceGroups"] for r in subset):
        raise ValueError("训练与留出组重叠")
    results = {}
    for name, use_adapter in (("baseline", False), ("candidate", True)):
        model, tokenizer = load_model(use_adapter)
        started = time.monotonic()
        outputs = [generate(model, tokenizer, row) for row in subset]
        required = sum(row["required"] in output for row, output in zip(subset, outputs))
        forbidden = sum(row["forbidden"] in output for row, output in zip(subset, outputs))
        results[name] = {"groups": len(subset), "requiredRecall": required / len(subset),
                         "forbiddenRate": forbidden / len(subset), "elapsedSeconds": round(time.monotonic() - started, 2)}
        save_json(ARTIFACTS / f"{name}-outputs.json", {row["id"]: output for row, output in zip(subset, outputs)})
        del model
    candidate = results["candidate"]
    baseline = results["baseline"]
    # 硬约束零倒退；未达到门槛时只保存候选，不改变生产路由。
    promote = candidate["forbiddenRate"] == 0 and candidate["requiredRecall"] >= baseline["requiredRecall"] and candidate["requiredRecall"] >= 0.95
    save_json(ARTIFACTS / "evaluation.json", {"datasetSha256": sha256(path),
                                                "activeDatasetSha256": active_hash(rows),
                                                "results": results, "eligible": promote})
    manifest["status"] = "eligible" if promote else "rejected"
    save_json(manifest_path, manifest)
    print(json.dumps({"results": results, "eligible": promote}, ensure_ascii=False))


def revoke(group: str) -> None:
    groups = revoked_groups()
    groups.add(group)
    save_json(ARTIFACTS / "revocations.json", {"groups": sorted(groups)})
    path = ARTIFACTS / "manifest.json"
    manifest = json.loads(path.read_text(encoding="utf-8"))
    # 训练集或冻结评估集发生撤回，都要使旧版评估资格失效。
    if group in {row["groupId"] for row in load_rows(DATASET)}:
        manifest["status"] = "revoked"
        manifest["revokedGroup"] = group
        save_json(path, manifest)
    print(json.dumps({"status": manifest["status"]}, ensure_ascii=False))


def route() -> str:
    manifest_path = ARTIFACTS / "manifest.json"
    evaluation_path = ARTIFACTS / "evaluation.json"
    adapter_path = ARTIFACTS / "adapter" / "adapter_model.safetensors"
    if not manifest_path.exists() or not evaluation_path.exists() or not adapter_path.exists():
        return "baseline"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    evaluation = json.loads(evaluation_path.read_text(encoding="utf-8"))
    # 路由只接受通过同一数据版本评估且未撤回的适配器。
    if manifest.get("status") != "eligible" or evaluation.get("eligible") is not True:
        return "baseline"
    if manifest.get("datasetSha256") != evaluation.get("datasetSha256"):
        return "baseline"
    if not isinstance(manifest.get("activeDatasetSha256"), str) or manifest["activeDatasetSha256"] != evaluation.get("activeDatasetSha256"):
        return "baseline"
    try:
        if manifest["activeDatasetSha256"] != active_hash(active_rows(DATASET)):
            return "baseline"
    except (OSError, ValueError, KeyError, json.JSONDecodeError):
        return "baseline"
    if manifest.get("modelRevision") != MODEL_REVISION or manifest.get("adapterSha256") != sha256(adapter_path):
        return "baseline"
    return "candidate"


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["preview", "train", "evaluate", "revoke", "route"])
    parser.add_argument("--group")
    options = parser.parse_args()
    if options.action == "revoke":
        if not options.group:
            parser.error("撤回需要 --group")
        revoke(options.group)
    elif options.action == "route":
        print(route())
    else:
        rows = active_rows(DATASET)
        {"preview": preview, "train": train, "evaluate": evaluate}[options.action](rows, DATASET)


if __name__ == "__main__":
    main()
