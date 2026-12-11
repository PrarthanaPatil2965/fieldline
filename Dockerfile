# Production image for Railway (or any container host).
FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HOST=0.0.0.0 \
    PORT=8080

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .

EXPOSE 8080
# Railway sets PORT at runtime; run_fastapi.py reads HOST and PORT.
CMD ["python", "run_fastapi.py"]
