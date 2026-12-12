"""Execute one Colab notebook headless and assert on its output.

Usage: run-colab-notebook.py NOTEBOOK [--expect SUBSTRING ...]

Run by scripts/run-colab-notebooks.mjs inside a venv with the pins from
examples/colab/requirements-ci.txt. Exits non-zero if any cell raises, if the
notebook is not valid nbformat, or if an expected substring is missing from the
combined cell output. Prints the output so a PR can quote it.
"""
import sys
import nbformat
from nbclient import NotebookClient

path, expects = sys.argv[1], [a for i, a in enumerate(sys.argv) if i > 1 and sys.argv[i - 1] == "--expect"]
nb = nbformat.read(path, as_version=4)
nbformat.validate(nb)
NotebookClient(nb, timeout=180, kernel_name="python3", resources={"metadata": {"path": "."}}).execute()

text = "\n".join(
    o.get("text", "") if o.output_type == "stream" else ""
    for c in nb.cells if c.cell_type == "code" for o in c.outputs
)
errors = [o for c in nb.cells if c.cell_type == "code" for o in c.outputs if o.output_type == "error"]
print(f"--- {path}: executed {sum(c.cell_type == 'code' for c in nb.cells)} code cells ---")
print(text)
missing = [e for e in expects if e not in text]
if errors or missing:
    sys.exit(f"FAILED {path}: errors={len(errors)} missing_output={missing}")
