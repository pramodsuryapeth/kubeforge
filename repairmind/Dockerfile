# RepairMind: evidence-based diagnosis + remediation engine with pluggable domain packs.
# Build context: repository root.  Packs are baked in from ./packs; mount your own
# folder over /srv/packs (or set PACKS_DIR) to add or replace packs without rebuilding.
FROM python:3.13.18-slim-trixie
WORKDIR /srv
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 \
    PACKS_DIR=/srv/packs \
    OUTCOMES_PATH=/data/outcomes.json CASES_PATH=/data/cases.json \
    EXPERIENCE_PATH=/data/experience.json DYNAMIC_KB_PATH=/data/dynamic_kb.json
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY repairmind ./repairmind
COPY packs ./packs
RUN useradd --system --uid 10001 repairmind && mkdir -p /data && chown repairmind /data
USER repairmind
VOLUME ["/data"]
EXPOSE 8000
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=5 \
  CMD python -c "import urllib.request;urllib.request.urlopen('http://127.0.0.1:8000/health')" || exit 1
# With more than one pack installed, set DEFAULT_PACK (e.g. -e DEFAULT_PACK=kubeforge).
CMD ["uvicorn", "repairmind.main:app", "--host", "0.0.0.0", "--port", "8000"]
