from fastapi import FastAPI

app = FastAPI(title="gateway-ml")


@app.get("/healthz")
def healthz():
    return {"status": "ok", "service": "ml"}
