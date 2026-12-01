from fastapi import FastAPI
from .routers import items
from app.db import session

app = FastAPI()
app.include_router(items.router, prefix="/v1")


@app.get("/health")
async def health():
    return {"ok": True, "db": session.DATABASE_URL is not None}
