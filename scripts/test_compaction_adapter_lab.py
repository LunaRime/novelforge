"""离线实验的分组和撤回门禁回归。"""

import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

MODULE_PATH = Path(__file__).with_name("compaction_adapter_lab.py")
SPEC = importlib.util.spec_from_file_location("compaction_adapter_lab", MODULE_PATH)
lab = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(lab)


class CompactionAdapterLabTest(unittest.TestCase):
    def test_fixture_has_isolated_holdout(self):
        rows = lab.load_rows(Path("logs/tmp/compaction-training-v1.jsonl"))
        self.assertEqual(len(rows), 100)
        self.assertGreaterEqual(sum(row["split"] == "holdout" for row in rows), 30)
        self.assertEqual(len({row["groupId"] for row in rows}), len(rows))

    def test_changed_dataset_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            source = lab.DATASET.read_text(encoding="utf-8")
            changed = Path(directory) / "changed.jsonl"
            changed.write_text(source.replace("compact-1", "changed-1", 1), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "合成数据集"):
                lab.load_rows(changed)

    def test_revoke_blocks_candidate_route(self):
        with tempfile.TemporaryDirectory() as directory:
            artifact_dir = Path(directory)
            rows = lab.load_rows(Path("logs/tmp/compaction-training-v1.jsonl"))
            selected = rows[0]["groupId"]
            active = lab.active_hash(rows)
            lab.save_json(artifact_dir / "evaluation.json", {"eligible": True, "datasetSha256": "data", "activeDatasetSha256": active})
            (artifact_dir / "adapter").mkdir()
            adapter_path = artifact_dir / "adapter" / "adapter_model.safetensors"
            adapter_path.write_bytes(b"synthetic")
            lab.save_json(artifact_dir / "manifest.json", {
                "status": "eligible", "sourceGroups": [selected], "datasetSha256": "data",
                "activeDatasetSha256": active,
                "modelRevision": lab.MODEL_REVISION, "adapterSha256": lab.sha256(adapter_path),
            })
            with patch.object(lab, "ARTIFACTS", artifact_dir):
                self.assertEqual(lab.route(), "candidate")
                lab.revoke("unrelated")
                self.assertEqual(lab.route(), "candidate")
                lab.revoke(selected)
                self.assertEqual(lab.route(), "baseline")
                self.assertIn(selected, lab.revoked_groups())
                self.assertNotIn(selected, {row["groupId"] for row in lab.active_rows(lab.DATASET)})

    def test_holdout_withdrawal_invalidates_evaluation(self):
        with tempfile.TemporaryDirectory() as directory:
            artifact_dir = Path(directory)
            rows = lab.load_rows(lab.DATASET)
            training = next(row["groupId"] for row in rows if row["split"] == "train")
            holdout = next(row["groupId"] for row in rows if row["split"] == "holdout")
            active = lab.active_hash(rows)
            adapter = artifact_dir / "adapter" / "adapter_model.safetensors"
            adapter.parent.mkdir()
            adapter.write_bytes(b"synthetic")
            lab.save_json(artifact_dir / "manifest.json", {
                "status": "eligible", "sourceGroups": [training], "datasetSha256": "data",
                "activeDatasetSha256": active, "modelRevision": lab.MODEL_REVISION,
                "adapterSha256": lab.sha256(adapter),
            })
            lab.save_json(artifact_dir / "evaluation.json", {
                "eligible": True, "datasetSha256": "data", "activeDatasetSha256": active,
            })
            with patch.object(lab, "ARTIFACTS", artifact_dir):
                self.assertEqual(lab.route(), "candidate")
                lab.revoke(holdout)
                self.assertEqual(lab.route(), "baseline")


if __name__ == "__main__":
    unittest.main()
