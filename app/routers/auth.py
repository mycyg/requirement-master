import secrets

from fastapi import APIRouter, Depends, Header, HTTPException, Response, status
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from auth import (
    LOCAL_CLIENT_HEADER,
    current_user,
    forget_presented_client_token,
    forget_user_cookie,
    get_or_create_user,
    issue_cookie,
    optional_current_user,
)
from config import settings
from db import get_db
from models import User
from services.presence import forget_user

router = APIRouter(prefix="/api/auth", tags=["auth"])


class IdentifyIn(BaseModel):
    nickname: str = Field(min_length=1, max_length=64)
    # Only needed when claiming an admin nickname on a fresh device; ignored otherwise.
    admin_secret: str | None = Field(default=None, max_length=256)


def _validate_nickname(nickname: str) -> str:
    """Reject nicknames that would collide with internal tombstone format
    or contain control characters. Doesn't otherwise restrict — UTF-8
    Chinese / emoji are fine."""
    n = nickname.strip()
    if not n:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="empty nickname")
    if n.startswith("_deleted_"):
        # Reserved prefix used by delete_user to tombstone deceased
        # accounts. Letting users self-register with this would let them
        # impersonate the visual style of admin's deleted records.
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="昵称不能以 _deleted_ 开头")
    if any(c in n for c in "\r\n\t\x00"):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="昵称不能包含控制字符")
    return n


class IdentifyOut(BaseModel):
    id: str
    nickname: str
    created: bool
    is_admin: bool = False
    availability_status: str = "free"
    availability_text: str | None = None


@router.post("/identify", response_model=IdentifyOut)
def identify(
    payload: IdentifyIn,
    response: Response,
    db: Session = Depends(get_db),
    current: User | None = Depends(optional_current_user),
) -> IdentifyOut:
    # LAN/nickname identity model: matching a nickname reuses the existing
    # account. This is intentional for NORMAL users — they routinely clear
    # cookies, swap devices, or onboard a fresh client; rejecting nickname
    # reuse would permanently lock them out with no recovery path.
    nickname = _validate_nickname(payload.nickname)
    user, created = get_or_create_user(db, nickname)
    # Admin-claim gate: nickname reuse on an ADMIN account is a privilege
    # escalation (delete users, grant/revoke admin, reindex, read tombstones).
    # So an existing admin account can only be (re)claimed by a caller who is
    # ALREADY that admin — proven by their cookie or durable client token — or
    # who presents the configured admin-claim secret. Non-admin reuse unchanged.
    if bool(getattr(user, "is_admin", False)) and (current is None or current.id != user.id):
        secret = settings.admin_claim_secret
        provided = payload.admin_secret or ""
        if not secret or not secrets.compare_digest(provided, secret):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="该昵称是管理员账号，需要管理员口令才能在新设备登录",
            )
    db.commit()
    issue_cookie(response, user)
    return IdentifyOut(
        id=user.id, nickname=user.nickname, created=created,
        is_admin=bool(getattr(user, "is_admin", False)),
        availability_status=user.availability_status or "free",
        availability_text=user.availability_text,
    )


@router.get("/me", response_model=IdentifyOut | None)
def me(user: User | None = Depends(optional_current_user)) -> IdentifyOut | None:
    if user is None:
        return None
    return IdentifyOut(
        id=user.id, nickname=user.display_name, created=False,
        is_admin=bool(getattr(user, "is_admin", False)),
        availability_status=user.availability_status or "free",
        availability_text=user.availability_text,
    )


@router.post("/logout")
def logout(
    response: Response,
    db: Session = Depends(get_db),
    user: User = Depends(current_user),
    x_yqgl_client_token: str | None = Header(default=None, alias=LOCAL_CLIENT_HEADER),
) -> dict:
    forget_user_cookie(db, user)
    revoked_user_id = forget_presented_client_token(db, x_yqgl_client_token)
    db.commit()
    response.delete_cookie("yqgl_id")
    forget_user(user.id)
    if revoked_user_id and revoked_user_id != user.id:
        forget_user(revoked_user_id)
    return {"ok": True}
