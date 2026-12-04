# KubeForge AI service (FastAPI). Build context: ./ai-service
FROM python:3.13.18-slim-trixie
WORKDIR /srv
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 OUTCOMES_PATH=/data/outcomes.json CASES_PATH=/data/cases.json
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app ./app
COPY kb ./kb
RUN useradd --system --uid 10001 kubeforge && mkdir -p /data && chown kubeforge /data
USER kubeforge
VOLUME ["/data"]
EXPOSE 8000
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=5 \
  CMD python -c "import urllib.request;urllib.request.urlopen('http://127.0.0.1:8000/health')" || exit 1
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
