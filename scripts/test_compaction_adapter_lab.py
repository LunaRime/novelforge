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

    def test_revoke_blocks_candidate_route(self):
        with tempfile.TemporaryDirectory() as directory:
            artifact_dir = Path(directory)
            lab.save_json(artifact_dir / "manifest.json", {"status": "eligible", "sourceGroups": ["selected"], "datasetSha256": "data"})
            lab.save_json(artifact_dir / "evaluation.json", {"eligible": True, "datasetSha256": "data"})
            (artifact_dir / "adapter").mkdir()
            (artifact_dir / "adapter" / "adapter_model.safetensors").write_bytes(b"synthetic")
            with patch.object(lab, "ARTIFACTS", artifact_dir):
                self.assertEqual(lab.route(), "candidate")
                lab.revoke("unrelated")
                self.assertEqual(lab.route(), "candidate")
                lab.revoke("selected")
                self.assertEqual(lab.route(), "baseline")


if __name__ == "__main__":
    unittest.main()
