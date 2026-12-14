"""Windows Task Scheduler entry point. Keep a console-free process tree and exit status."""
import os
from pathlib import Path
import subprocess
import sys


if __name__ == '__main__':
    python = Path(sys.executable).with_name('python.exe')
    worker = Path(__file__).with_name('ranked_reel_worker.py')
    raise SystemExit(subprocess.call(
        [python, worker, *sys.argv[1:]],
        # agy's detached updater starts a new console even under CREATE_NO_WINDOW.
        env={**os.environ, 'AGY_CLI_DISABLE_AUTO_UPDATE': 'true'},
        creationflags=subprocess.CREATE_NO_WINDOW,
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    ))
