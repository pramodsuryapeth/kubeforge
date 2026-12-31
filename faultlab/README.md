# Fault lab: how the AI learns

No language model. A fix enters the knowledge base only when it was proven here.

    cd faultlab
    for x in "ubuntu ubuntu:24.04" "debian debian:12" "rocky rockylinux:9"; do set -- $x; docker build -t kf-faultlab:$1 --build-arg BASE=$2 .; done
    docker build -t kf-faultlab:powershell -f powershell.Dockerfile .
    python3 lab.py --jobs 4                              # break, fix, check: about 4 min; --only lnx-xxx for one
    python3 check_windows.py                             # Windows commands against real Windows Server 2016/2019 command lists
    ../ai-service/.venv/bin/python learn.py [--apply]    # adds proven fixes one by one, rejects any that makes an answer worse: about 2 min
    ../ai-service/.venv/bin/python measure.py --details  # accuracy; results/before and results/after hold the 2026-12-30 scores

- New faults: `faults_packages.py`, `faults_services.py`; Windows: `faults.py`. Low and medium risk run on customers' hosts without asking.
- `heldout.py` / `heldout_logs.json` are the hidden test. Never choose keywords from them. Checksums: `results/heldout.sha256`.
- Never `--privileged`: it can end the desktop session.

## Command knowledge (`commands/`)

Which command fits a task, what a command does, wrong PowerShell parameters. Documentation, not proven fixes: it only suggests, and repairs never use it.

    D=~/Desktop/kubeforge-training-data                  # downloads; sources and licences: ai-service/app/commands_data/NOTICE.md
    python3 -I commands/build.py $D                      # catalogue.json.gz
    <python with torch, scipy> commands/learn_vectors.py $D ../ai-service/app/commands_data/vectors.npz --epochs 5   # 80 s; run again after every build
    <same python> commands/train.py weights $D           # tunes on practice_questions.txt only
    <same python> commands/train.py score $D --hidden    # results/commands
    cp ../ai-service/app/commands.py ../repairmind/repairmind/ && cp ../ai-service/app/commands_data/* ../repairmind/repairmind/commands_data/

- Never tune on `hidden_questions.txt` (checksum beside it). Another system or language: add a reader in `build.py` and its licence in SOURCES.

## Pod reader (`ai-service/app/pods.py`)

Names why a pod fails and quotes the proof; advice only. `podcauses.py ~/Desktop/kubeforge-training-data` scores it on Kaggle K8s-EvidenceBench (yentrinhthihai, CC BY 4.0).
First run on the hidden app: 95 % exact (`results/pods/`). Those failures have been seen since, so a new claim needs new failures. New cause: one line in CAUSES, one check in `read()`, one test.
