"""Fast API smoke test for the core requirement workflow.

This script avoids LLM calls and external services. It exercises identity,
project/request creation, attachment permissions, dispatch, sync manifest access,
claiming, and assignee-only status transitions against a temporary SQLite DB.
"""
from __future__ import annotations

import os
import shutil
import sys
import tempfile
import time
import zipfile
import asyncio
import io
from datetime import datetime, timedelta, timezone
from pathlib import Path


def expect(status_code: int, actual: int, body: str) -> None:
    assert actual == status_code, f"expected {status_code}, got {actual}: {body}"


def zip_bytes(filename: str, body: bytes) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as z:
        z.writestr(filename, body)
    return out.getvalue()


def main() -> None:
    root = Path(tempfile.mkdtemp(prefix="yqgl-smoke-"))
    try:
        os.environ["DATABASE_URL"] = "sqlite:///" + str(root / "test.db").replace("\\", "/")
        os.environ["DATA_DIR"] = str(root / "data")
        os.environ["APP_ENV"] = "development"
        os.environ["COOKIE_SECRET"] = "dev-test-secret"
        os.environ["LLM_API_KEY"] = ""

        sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "app"))

        from fastapi.testclient import TestClient
        from sqlalchemy import create_engine, text

        from db import SessionLocal, engine
        from main import app, _resume_stuck_jobs
        from models import (
            Base,
            Delivery,
            MeetingInsight,
            Notification,
            ProjectDriveVersion,
            Requirement,
            RequirementAssignment,
            RequirementWorkspace,
            ScheduleEvent,
            User,
        )
        from routers import delivery_upload as delivery_upload_router
        from routers import meetings as meetings_router
        from routers import project_drive as project_drive_router
        from services import delivery_doc
        from services.schedule import encode_participants
        from services.schema_migrations import ensure_runtime_schema
        due = (datetime.now(timezone.utc) + timedelta(days=2)).isoformat()

        delivery_doc_calls = {"count": 0}

        async def _fake_generate_doc(*_args, **_kwargs) -> str:
            delivery_doc_calls["count"] += 1
            if delivery_doc_calls["count"] >= 2:
                await asyncio.sleep(0.5)
            return "## Smoke delivery doc\n\nOK"

        delivery_upload_router.generate_doc = _fake_generate_doc

        delivery_doc_zip = root / "large-delivery-doc.zip"
        with zipfile.ZipFile(delivery_doc_zip, "w") as z:
            z.writestr("large.txt", "x" * 128)
        old_delivery_parse_cap = delivery_doc.MAX_SYNC_PARSE_BYTES
        old_delivery_parse_file = delivery_doc.parse_file
        delivery_doc.MAX_SYNC_PARSE_BYTES = 16
        try:
            def _fail_parse(_path: Path) -> tuple[str, str]:
                raise AssertionError("large delivery preview should skip synchronous parse_file")

            delivery_doc.parse_file = _fail_parse
            files_block, _ = delivery_doc._build_delivery_context(delivery_doc_zip, [])
            assert "large.txt" in files_block and len(files_block) < 3000, files_block
        finally:
            delivery_doc.parse_file = old_delivery_parse_file
            delivery_doc.MAX_SYNC_PARSE_BYTES = old_delivery_parse_cap

        legacy_engine = create_engine("sqlite:///" + str(root / "legacy.db").replace("\\", "/"), future=True)
        Base.metadata.create_all(legacy_engine)
        with legacy_engine.begin() as conn:
            conn.execute(text("DROP TABLE meeting_insights"))
            conn.execute(text("""
                CREATE TABLE meeting_insights (
                    id VARCHAR(32) PRIMARY KEY,
                    meeting_id VARCHAR(32) NOT NULL,
                    kind VARCHAR(32) NOT NULL,
                    title VARCHAR(256) NOT NULL,
                    description TEXT NOT NULL,
                    target_requirement_id VARCHAR(32),
                    confidence_reason TEXT,
                    status VARCHAR(32) DEFAULT 'pending' NOT NULL,
                    confirmed_by_user_id VARCHAR(32),
                    confirmed_at DATETIME,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL
                )
            """))
            conn.execute(text("""
                INSERT INTO requirements (
                    id, code, project_id, submitter_user_id, title, raw_description,
                    status, priority, sync_state, source_meeting_id
                )
                VALUES (
                    'legacy-req', 'LEG-001', 'legacy-project', 'legacy-user',
                    'Legacy confirmed insight', 'legacy confirmed meeting insight',
                    'draft', 'normal', 'pending', 'legacy-meeting'
                )
            """))
            conn.execute(text("""
                INSERT INTO meeting_insights (
                    id, meeting_id, kind, title, description, status
                )
                VALUES (
                    'legacy-insight', 'legacy-meeting', 'new_requirement',
                    'Legacy confirmed insight', 'already created before column existed',
                    'confirmed'
                )
            """))
            conn.execute(text("""
                INSERT INTO requirements (
                    id, code, project_id, submitter_user_id, title, raw_description,
                    status, priority, sync_state, source_meeting_id
                )
                VALUES (
                    'legacy-change-req', 'LEG-002', 'legacy-project', 'legacy-user',
                    'Legacy change insight', 'legacy confirmed requirement change',
                    'draft', 'normal', 'pending', 'legacy-change-meeting'
                )
            """))
            conn.execute(text("""
                INSERT INTO meeting_insights (
                    id, meeting_id, kind, title, description, status
                )
                VALUES (
                    'legacy-change-insight', 'legacy-change-meeting', 'requirement_change',
                    'Legacy change insight', 'requirement_change also creates a draft requirement',
                    'confirmed'
                )
            """))
            conn.execute(text("""
                INSERT INTO requirements (
                    id, code, project_id, submitter_user_id, title, raw_description,
                    status, priority, sync_state, source_meeting_id
                )
                VALUES (
                    'ambiguous-req', 'LEG-003', 'legacy-project', 'legacy-user',
                    'Only requirement title', 'ambiguous fallback should not over-link',
                    'draft', 'normal', 'pending', 'ambiguous-meeting'
                )
            """))
            conn.execute(text("""
                INSERT INTO meeting_insights (
                    id, meeting_id, kind, title, description, status
                )
                VALUES
                    ('ambiguous-insight-a', 'ambiguous-meeting', 'new_requirement', 'Ambiguous A', 'first unmatched insight', 'confirmed'),
                    ('ambiguous-insight-b', 'ambiguous-meeting', 'new_requirement', 'Ambiguous B', 'second unmatched insight', 'confirmed')
            """))
            conn.execute(text("""
                INSERT INTO requirements (
                    id, code, project_id, submitter_user_id, title, raw_description,
                    status, priority, sync_state, source_meeting_id
                )
                VALUES (
                    'mixed-req', 'LEG-004', 'legacy-project', 'legacy-user',
                    'Mixed exact', 'exact match should not be reused by fallback',
                    'draft', 'normal', 'pending', 'mixed-meeting'
                )
            """))
            conn.execute(text("""
                INSERT INTO meeting_insights (
                    id, meeting_id, kind, title, description, status
                )
                VALUES
                    ('mixed-insight-exact', 'mixed-meeting', 'new_requirement', 'Mixed exact', 'exact match', 'confirmed'),
                    ('mixed-insight-unmatched', 'mixed-meeting', 'new_requirement', 'Mixed unmatched', 'must stay retryable', 'confirmed')
            """))
            conn.execute(text("""
                INSERT INTO requirements (
                    id, code, project_id, submitter_user_id, title, raw_description,
                    status, priority, sync_state, source_meeting_id
                )
                VALUES (
                    'dup-title-req', 'LEG-005', 'legacy-project', 'legacy-user',
                    'Duplicate title', 'same-title ambiguity should not auto-link',
                    'draft', 'normal', 'pending', 'dup-title-meeting'
                )
            """))
            conn.execute(text("""
                INSERT INTO meeting_insights (
                    id, meeting_id, kind, title, description, status
                )
                VALUES
                    ('dup-title-insight-a', 'dup-title-meeting', 'new_requirement', 'Duplicate title', 'first same title', 'confirmed'),
                    ('dup-title-insight-b', 'dup-title-meeting', 'new_requirement', 'Duplicate title', 'second same title', 'confirmed')
            """))
        ensure_runtime_schema(legacy_engine)
        with legacy_engine.begin() as conn:
            legacy_columns = {row[1] for row in conn.execute(text("PRAGMA table_info(meeting_insights)")).fetchall()}
            assert "created_requirement_id" in legacy_columns, "legacy meeting_insights migration missed created_requirement_id"
            linked_req = conn.execute(
                text("SELECT created_requirement_id FROM meeting_insights WHERE id = 'legacy-insight'")
            ).scalar_one()
            assert linked_req == "legacy-req", "legacy confirmed meeting insight was not linked to its created requirement"
            linked_change_req = conn.execute(
                text("SELECT created_requirement_id FROM meeting_insights WHERE id = 'legacy-change-insight'")
            ).scalar_one()
            assert linked_change_req == "legacy-change-req", "legacy requirement_change insight was not linked"
            ambiguous_link_count = conn.execute(text("""
                SELECT COUNT(*) FROM meeting_insights
                WHERE meeting_id = 'ambiguous-meeting' AND created_requirement_id IS NOT NULL
            """)).scalar_one()
            assert ambiguous_link_count == 0, "ambiguous legacy insights should not all link to one requirement"
            mixed_exact = conn.execute(
                text("SELECT created_requirement_id FROM meeting_insights WHERE id = 'mixed-insight-exact'")
            ).scalar_one()
            mixed_unmatched = conn.execute(
                text("SELECT created_requirement_id FROM meeting_insights WHERE id = 'mixed-insight-unmatched'")
            ).scalar_one()
            assert mixed_exact == "mixed-req", "exact legacy insight did not link"
            assert mixed_unmatched is None, "fallback reused an already-linked requirement"
            duplicate_title_link_count = conn.execute(text("""
                SELECT COUNT(*) FROM meeting_insights
                WHERE meeting_id = 'dup-title-meeting' AND created_requirement_id IS NOT NULL
            """)).scalar_one()
            assert duplicate_title_link_count == 0, "same-title legacy ambiguity should not auto-link"
        with legacy_engine.begin() as conn:
            conn.execute(text("""
                INSERT INTO requirements (
                    id, code, project_id, submitter_user_id, title, raw_description,
                    status, priority, sync_state, source_meeting_id
                )
                VALUES (
                    'partial-req', 'LEG-006', 'legacy-project', 'legacy-user',
                    'Partial title', 'already linked before rerun',
                    'draft', 'normal', 'pending', 'partial-meeting'
                )
            """))
            conn.execute(text("""
                INSERT INTO meeting_insights (
                    id, meeting_id, kind, title, description, status, created_requirement_id
                )
                VALUES
                    ('partial-linked', 'partial-meeting', 'new_requirement', 'Partial title', 'already linked', 'confirmed', 'partial-req'),
                    ('partial-unlinked', 'partial-meeting', 'new_requirement', 'Partial title', 'must stay retryable', 'confirmed', NULL)
            """))
        ensure_runtime_schema(legacy_engine)
        with legacy_engine.begin() as conn:
            partial_unlinked = conn.execute(
                text("SELECT created_requirement_id FROM meeting_insights WHERE id = 'partial-unlinked'")
            ).scalar_one()
            assert partial_unlinked is None, "exact-title rerun reused an already-linked requirement"

        with TestClient(app) as alice, TestClient(app) as bob, TestClient(app) as carl, TestClient(app) as dana:
            r = alice.post("/api/auth/identify", json={"nickname": "alice"})
            expect(200, r.status_code, r.text)
            alice_id = r.json()["id"]
            r = bob.post("/api/auth/identify", json={"nickname": "bob"})
            expect(200, r.status_code, r.text)
            bob_id = r.json()["id"]
            r = carl.post("/api/auth/identify", json={"nickname": "carl"})
            expect(200, r.status_code, r.text)
            carl_id = r.json()["id"]
            r = dana.post("/api/auth/identify", json={"nickname": "dana"})
            expect(200, r.status_code, r.text)
            dana_id = r.json()["id"]
            # Re-identifying as an existing nickname from a fresh client reuses
            # the account (LAN trust model). This used to 409, but that locked
            # any user out of their account after cookie expiry — see
            # services/auth.py /identify for details.
            with TestClient(app) as intruder:
                r = intruder.post("/api/auth/identify", json={"nickname": "alice"})
                expect(200, r.status_code, r.text)
                assert r.json()["id"] == alice_id, r.text

            def register_device(client, name: str) -> tuple[dict[str, str], str]:
                resp = client.post(
                    "/api/client-devices/register",
                    json={"device_name": f"smoke-{name}", "platform": "smoke"},
                )
                expect(201, resp.status_code, resp.text)
                body = resp.json()
                return {"X-YQGL-Client-Token": body["client_token"]}, body["device"]["id"]

            with TestClient(app) as eve:
                r = eve.post("/api/auth/identify", json={"nickname": "eve"})
                expect(200, r.status_code, r.text)
                eve_local, _ = register_device(eve, "eve")
                r = eve.get("/api/auth/me", headers=eve_local)
                expect(200, r.status_code, r.text)
                r = eve.post("/api/auth/logout", headers=eve_local)
                expect(200, r.status_code, r.text)
                r = eve.get("/api/auth/me", headers=eve_local)
                expect(200, r.status_code, r.text)
                assert r.json() is None, "logout should revoke current desktop client token"

            with TestClient(app) as cookie_client, TestClient(app) as token_owner, TestClient(app) as token_probe:
                r = cookie_client.post("/api/auth/identify", json={"nickname": "cookie-user"})
                expect(200, r.status_code, r.text)
                r = token_owner.post("/api/auth/identify", json={"nickname": "token-user"})
                expect(200, r.status_code, r.text)
                token_headers, _ = register_device(token_owner, "mismatch-token")
                revoke_headers, revoke_device_id = register_device(token_owner, "mismatch-revoke")
                r = cookie_client.get("/api/auth/me", headers=token_headers)
                expect(200, r.status_code, r.text)
                assert r.json()["nickname"] == "token-user", r.text
                r = cookie_client.post("/api/client-devices/revoke-current", headers=revoke_headers)
                expect(200, r.status_code, r.text)
                assert r.json()["id"] == revoke_device_id, r.text
                r = cookie_client.post("/api/auth/logout", headers=token_headers)
                expect(200, r.status_code, r.text)
                r = token_probe.get("/api/auth/me", headers=token_headers)
                expect(200, r.status_code, r.text)
                assert r.json() is None, "logout should revoke the presented client token even when cookie user differs"

            bob_local, bob_device_id = register_device(bob, "bob")
            carl_local, _ = register_device(carl, "carl")
            dana_local, _ = register_device(dana, "dana")

            r = alice.post("/api/projects", json={"name": "Smoke", "slug": "smoke"})
            expect(201, r.status_code, r.text)
            project_id = r.json()["id"]

            r = alice.post("/api/projects", json={"name": "State Smoke", "slug": "state-smoke"})
            expect(201, r.status_code, r.text)
            state_project_id = r.json()["id"]
            r = alice.post(
                f"/api/projects/{state_project_id}/requirements",
                json={"raw_description": "Archived project should seal child flows", "priority": "normal", "due_at": due},
            )
            expect(201, r.status_code, r.text)
            state_req_id = r.json()["id"]
            r = alice.post(f"/api/requirements/{state_req_id}/comments", json={"body": "before archive"})
            expect(200, r.status_code, r.text)
            r = bob.post(f"/api/projects/{state_project_id}/archive")
            expect(403, r.status_code, r.text)
            r = alice.post(f"/api/projects/{state_project_id}/archive")
            expect(200, r.status_code, r.text)
            assert r.json()["archived"] is True and r.json()["deleted_at"] is None, r.text
            for path in (
                f"/api/requirements/{state_req_id}/chat/messages",
                f"/api/requirements/{state_req_id}/comments",
                f"/api/requirements/{state_req_id}/activity",
            ):
                r = alice.get(path)
                expect(404, r.status_code, r.text)
            r = alice.post(f"/api/requirements/{state_req_id}/chat/answer", json={"text": "after archive"})
            expect(404, r.status_code, r.text)
            r = alice.get("/api/projects")
            expect(200, r.status_code, r.text)
            assert state_project_id not in {p["id"] for p in r.json()}, r.text
            r = alice.get("/api/projects", params={"state": "archived"})
            expect(200, r.status_code, r.text)
            assert state_project_id in {p["id"] for p in r.json()}, r.text
            r = alice.post(f"/api/projects/{state_project_id}/restore")
            expect(200, r.status_code, r.text)
            assert r.json()["archived"] is False, r.text
            r = alice.delete(f"/api/projects/{state_project_id}")
            expect(200, r.status_code, r.text)
            assert r.json()["deleted_at"] and r.json()["deleted_by_nickname"] == "alice", r.text
            r = alice.get("/api/projects", params={"state": "deleted"})
            expect(200, r.status_code, r.text)
            assert state_project_id in {p["id"] for p in r.json()}, r.text
            r = alice.post(f"/api/projects/{state_project_id}/restore")
            expect(200, r.status_code, r.text)
            assert r.json()["deleted_at"] is None and r.json()["archived"] is False, r.text

            r = alice.get("/api/users", params={"search": "bo"})
            expect(200, r.status_code, r.text)
            bob_option = next((u for u in r.json() if u["id"] == bob_id), None)
            assert bob_option, r.text
            assert bob_option["is_online"] is True, r.text
            assert "last_seen_at" in bob_option, r.text
            r = bob.put("/api/users/me/status", json={"availability_status": "busy", "availability_text": "smoke busy"})
            expect(200, r.status_code, r.text)
            assert r.json()["availability_status"] == "busy", r.text

            r = alice.post(f"/api/projects/{project_id}/drive/folders", json={"name": "docs"})
            expect(200, r.status_code, r.text)
            docs_id = r.json()["id"]
            r = alice.post(
                f"/api/projects/{project_id}/drive/folders/{docs_id}/comments",
                json={"body": "这里是普通说明，文件按 smoke 测试放。"},
            )
            expect(201, r.status_code, r.text)
            assert r.json()["status"] in {"posted", "draft_created"}, r.text
            r = alice.post(
                f"/api/projects/{project_id}/drive/folders/{docs_id}/comments",
                json={"body": "需求补充：请增加一个 smoke 导出按钮。"},
            )
            expect(201, r.status_code, r.text)
            assert r.json()["status"] == "draft_created" and r.json()["draft_requirement_id"], r.text
            drive_body = b"# Drive smoke\n\nhello from the project drive"
            r = alice.post(
                f"/api/projects/{project_id}/drive/upload/init",
                json={
                    "filename": "readme.md",
                    "total_size": len(drive_body),
                    "total_chunks": 1,
                    "mime": "text/markdown",
                    "parent_id": docs_id,
                    "conflict": "cancel",
                },
            )
            expect(200, r.status_code, r.text)
            upload_id = r.json()["upload_id"]
            assert upload_id, r.text
            r = alice.put(
                f"/api/projects/{project_id}/drive/upload/{upload_id}/chunk/0",
                content=drive_body,
                headers={"Content-Type": "application/octet-stream"},
            )
            expect(200, r.status_code, r.text)
            r = alice.post(f"/api/projects/{project_id}/drive/upload/{upload_id}/finalize")
            expect(200, r.status_code, r.text)
            drive_file_id = r.json()["id"]

            r = alice.post(
                f"/api/projects/{project_id}/drive/upload/init",
                json={
                    "filename": "readme.md",
                    "total_size": len(drive_body),
                    "total_chunks": 1,
                    "mime": "text/markdown",
                    "parent_id": docs_id,
                    "conflict": "cancel",
                },
            )
            expect(200, r.status_code, r.text)
            assert r.json()["conflict"] == "name_exists" and r.json()["upload_id"] is None, r.text

            r = bob.get(f"/api/projects/{project_id}/drive", params={"parent_id": docs_id})
            expect(200, r.status_code, r.text)
            assert any(i["id"] == drive_file_id for i in r.json()["items"]), r.text
            r = bob.get(f"/api/drive/files/{drive_file_id}/preview")
            expect(200, r.status_code, r.text)
            assert r.json()["preview_type"] == "markdown" and "Drive smoke" in r.json()["content"], r.text
            r = bob.get(f"/api/drive/files/{drive_file_id}/download")
            expect(200, r.status_code, r.text)
            assert r.content == drive_body, r.text

            html_body = b"<!doctype html><html><body><h1>HTML smoke preview</h1></body></html>"
            r = alice.post(
                f"/api/projects/{project_id}/drive/upload/init",
                json={
                    "filename": "preview.html",
                    "total_size": len(html_body),
                    "total_chunks": 1,
                    "mime": "text/html",
                    "parent_id": docs_id,
                    "conflict": "cancel",
                },
            )
            expect(200, r.status_code, r.text)
            html_upload_id = r.json()["upload_id"]
            assert html_upload_id, r.text
            r = alice.put(
                f"/api/projects/{project_id}/drive/upload/{html_upload_id}/chunk/0",
                content=html_body,
                headers={"Content-Type": "application/octet-stream"},
            )
            expect(200, r.status_code, r.text)
            r = alice.post(f"/api/projects/{project_id}/drive/upload/{html_upload_id}/finalize")
            expect(200, r.status_code, r.text)
            html_file_id = r.json()["id"]
            r = bob.get(f"/api/drive/files/{html_file_id}/preview")
            expect(200, r.status_code, r.text)
            html_preview = r.json()
            assert html_preview["preview_type"] == "html" and html_preview["render_url"], r.text
            r = bob.get(html_preview["render_url"])
            expect(200, r.status_code, r.text)
            assert r.headers["content-type"].startswith("text/html"), r.headers
            assert "sandbox" in r.headers.get("content-security-policy", ""), r.headers
            assert "HTML smoke preview" in r.text, r.text

            old_drive_parse_cap = project_drive_router.MAX_SYNC_PARSE_BYTES
            project_drive_router.MAX_SYNC_PARSE_BYTES = 16
            try:
                large_drive_body = b"# Drive smoke large enough to skip sync parsing"
                r = alice.post(
                    f"/api/projects/{project_id}/drive/upload/init",
                    json={
                        "filename": "large.md",
                        "total_size": len(large_drive_body),
                        "total_chunks": 1,
                        "mime": "text/markdown",
                        "parent_id": docs_id,
                        "conflict": "cancel",
                    },
                )
                expect(200, r.status_code, r.text)
                large_upload_id = r.json()["upload_id"]
                r = alice.put(
                    f"/api/projects/{project_id}/drive/upload/{large_upload_id}/chunk/0",
                    content=large_drive_body,
                    headers={"Content-Type": "application/octet-stream"},
                )
                expect(200, r.status_code, r.text)
                r = alice.post(f"/api/projects/{project_id}/drive/upload/{large_upload_id}/finalize")
                expect(200, r.status_code, r.text)
                large_drive_file_id = r.json()["id"]
                db = SessionLocal()
                try:
                    version = db.query(ProjectDriveVersion).filter(ProjectDriveVersion.item_id == large_drive_file_id).one()
                    assert version.parsed_text is None and version.parsed_text_path is None, "large drive upload should skip sync parsing"
                finally:
                    db.close()
            finally:
                project_drive_router.MAX_SYNC_PARSE_BYTES = old_drive_parse_cap

            r = alice.patch(f"/api/drive/items/{drive_file_id}", json={"name": "renamed.md"})
            expect(200, r.status_code, r.text)
            r = alice.post("/api/drive/bulk-download", json={"item_ids": [docs_id]})
            expect(200, r.status_code, r.text)
            assert r.content.startswith(b"PK"), "bulk zip should be a zip file"
            r = alice.delete(f"/api/drive/items/{drive_file_id}")
            expect(200, r.status_code, r.text)
            r = alice.get(f"/api/projects/{project_id}/drive", params={"trash": "true"})
            expect(200, r.status_code, r.text)
            assert any(i["id"] == drive_file_id for i in r.json()["items"]), r.text
            r = alice.post(f"/api/drive/items/{drive_file_id}/restore")
            expect(200, r.status_code, r.text)
            r = alice.post(f"/api/projects/{project_id}/drive/undo")
            expect(200, r.status_code, r.text)

            r = alice.post(f"/api/projects/{project_id}/drive/folders", json={"name": "restore-parent"})
            expect(200, r.status_code, r.text)
            restore_parent_id = r.json()["id"]
            nested_body = b"nested restore should bring back its folder"
            r = alice.post(
                f"/api/projects/{project_id}/drive/upload/init",
                json={
                    "filename": "nested.txt",
                    "total_size": len(nested_body),
                    "total_chunks": 1,
                    "mime": "text/plain",
                    "parent_id": restore_parent_id,
                    "conflict": "cancel",
                },
            )
            expect(200, r.status_code, r.text)
            nested_upload_id = r.json()["upload_id"]
            r = alice.put(
                f"/api/projects/{project_id}/drive/upload/{nested_upload_id}/chunk/0",
                content=nested_body,
                headers={"Content-Type": "application/octet-stream"},
            )
            expect(200, r.status_code, r.text)
            r = alice.post(f"/api/projects/{project_id}/drive/upload/{nested_upload_id}/finalize")
            expect(200, r.status_code, r.text)
            nested_file_id = r.json()["id"]
            r = alice.delete(f"/api/drive/items/{restore_parent_id}")
            expect(200, r.status_code, r.text)
            r = alice.post(f"/api/drive/items/{nested_file_id}/restore")
            expect(200, r.status_code, r.text)
            r = alice.get(f"/api/projects/{project_id}/drive")
            expect(200, r.status_code, r.text)
            assert any(i["id"] == restore_parent_id and i["deleted_at"] is None for i in r.json()["items"]), r.text
            r = alice.get(f"/api/projects/{project_id}/drive", params={"parent_id": restore_parent_id})
            expect(200, r.status_code, r.text)
            assert any(i["id"] == nested_file_id and i["deleted_at"] is None for i in r.json()["items"]), r.text
            r = alice.post(f"/api/projects/{project_id}/drive/undo")
            expect(200, r.status_code, r.text)
            r = alice.get(f"/api/projects/{project_id}/drive")
            expect(200, r.status_code, r.text)
            assert not any(i["id"] == restore_parent_id and i["deleted_at"] is None for i in r.json()["items"]), r.text
            r = alice.get(f"/api/projects/{project_id}/drive", params={"trash": "true"})
            expect(200, r.status_code, r.text)
            trash_ids = {i["id"] for i in r.json()["items"]}
            assert restore_parent_id in trash_ids and nested_file_id in trash_ids, r.text

            def upload_drive_file(filename: str, body: bytes, parent_id: str | None = None) -> str:
                resp = alice.post(
                    f"/api/projects/{project_id}/drive/upload/init",
                    json={
                        "filename": filename,
                        "total_size": len(body),
                        "total_chunks": 1,
                        "mime": "text/plain",
                        "parent_id": parent_id,
                        "conflict": "cancel",
                    },
                )
                expect(200, resp.status_code, resp.text)
                upload = resp.json()["upload_id"]
                assert upload, resp.text
                resp = alice.put(
                    f"/api/projects/{project_id}/drive/upload/{upload}/chunk/0",
                    content=body,
                    headers={"Content-Type": "application/octet-stream"},
                )
                expect(200, resp.status_code, resp.text)
                resp = alice.post(f"/api/projects/{project_id}/drive/upload/{upload}/finalize")
                expect(200, resp.status_code, resp.text)
                return resp.json()["id"]

            same_old_id = upload_drive_file("same.txt", b"old body")
            r = alice.delete(f"/api/drive/items/{same_old_id}")
            expect(200, r.status_code, r.text)
            same_new_id = upload_drive_file("same.txt", b"new body")
            r = alice.post(f"/api/drive/items/{same_old_id}/restore")
            expect(200, r.status_code, r.text)
            assert r.json()["id"] == same_old_id and r.json()["name"] != "same.txt", r.text
            r = alice.post(f"/api/projects/{project_id}/drive/undo")
            expect(200, r.status_code, r.text)
            r = alice.get(f"/api/projects/{project_id}/drive", params={"trash": "true"})
            expect(200, r.status_code, r.text)
            old_same = next((i for i in r.json()["items"] if i["id"] == same_old_id), None)
            assert old_same and old_same["name"] == "same.txt", r.text
            r = alice.get(f"/api/projects/{project_id}/drive")
            expect(200, r.status_code, r.text)
            assert any(i["id"] == same_new_id and i["name"] == "same.txt" for i in r.json()["items"]), r.text

            bulk_a_id = upload_drive_file("bulk-a.txt", b"bulk a")
            bulk_b_id = upload_drive_file("bulk-b.txt", b"bulk b")
            r = alice.post("/api/drive/bulk-delete", json={"item_ids": [bulk_a_id, bulk_b_id]})
            expect(200, r.status_code, r.text)
            r = alice.post("/api/drive/bulk-restore", json={"item_ids": [bulk_a_id, bulk_b_id]})
            expect(200, r.status_code, r.text)
            assert {i["id"] for i in r.json()["items"]} == {bulk_a_id, bulk_b_id}, r.text
            r = alice.post(f"/api/projects/{project_id}/drive/undo")
            expect(200, r.status_code, r.text)
            r = alice.get(f"/api/projects/{project_id}/drive", params={"trash": "true"})
            expect(200, r.status_code, r.text)
            trash_ids = {i["id"] for i in r.json()["items"]}
            assert bulk_a_id in trash_ids and bulk_b_id in trash_ids, r.text

            undo_parent_resp = alice.post(f"/api/projects/{project_id}/drive/folders", json={"name": "undo-parent"})
            expect(200, undo_parent_resp.status_code, undo_parent_resp.text)
            undo_parent_id = undo_parent_resp.json()["id"]
            previously_deleted_id = upload_drive_file("already-deleted.txt", b"deleted first", undo_parent_id)
            r = alice.delete(f"/api/drive/items/{previously_deleted_id}")
            expect(200, r.status_code, r.text)
            live_child_id = upload_drive_file("live-child.txt", b"deleted with folder", undo_parent_id)
            r = alice.delete(f"/api/drive/items/{undo_parent_id}")
            expect(200, r.status_code, r.text)
            r = alice.post(f"/api/projects/{project_id}/drive/undo")
            expect(200, r.status_code, r.text)
            r = alice.get(f"/api/projects/{project_id}/drive", params={"parent_id": undo_parent_id})
            expect(200, r.status_code, r.text)
            visible_ids = {i["id"] for i in r.json()["items"]}
            assert live_child_id in visible_ids and previously_deleted_id not in visible_ids, r.text
            r = alice.get(f"/api/projects/{project_id}/drive", params={"trash": "true"})
            expect(200, r.status_code, r.text)
            assert previously_deleted_id in {i["id"] for i in r.json()["items"]}, r.text

            r = alice.post(f"/api/projects/{project_id}/drive/folders", json={"name": "zip-a"})
            expect(200, r.status_code, r.text)
            zip_a_id = r.json()["id"]
            r = alice.post(f"/api/projects/{project_id}/drive/folders", json={"name": "zip-b"})
            expect(200, r.status_code, r.text)
            zip_b_id = r.json()["id"]
            zip_a_file = upload_drive_file("report.txt", b"zip a", zip_a_id)
            zip_b_file = upload_drive_file("report.txt", b"zip b", zip_b_id)
            r = alice.post("/api/drive/bulk-download", json={"item_ids": [zip_a_file, zip_b_file]})
            expect(200, r.status_code, r.text)
            with zipfile.ZipFile(io.BytesIO(r.content)) as z:
                names = z.namelist()
                assert len(names) == len(set(names)), names
                assert "zip-a/report.txt" in names and "zip-b/report.txt" in names, names
            r = alice.post("/api/drive/bulk-download", json={"item_ids": [zip_a_id, zip_a_file]})
            expect(200, r.status_code, r.text)
            with zipfile.ZipFile(io.BytesIO(r.content)) as z:
                names = z.namelist()
                assert len(names) == len(set(names)) and names.count("zip-a/report.txt") == 1, names

            r = alice.post(
                f"/api/projects/{project_id}/requirements",
                json={"raw_description": "Build a smoke-test artifact", "priority": "normal", "due_at": due},
            )
            expect(201, r.status_code, r.text)
            req_id = r.json()["id"]

            r = alice.post(
                f"/api/projects/{project_id}/requirements",
                json={"raw_description": "No DDL should not dispatch", "priority": "normal"},
            )
            expect(201, r.status_code, r.text)
            no_due_id = r.json()["id"]
            db = SessionLocal()
            try:
                no_due = db.query(Requirement).filter(Requirement.id == no_due_id).one()
                no_due.title = "No DDL"
                no_due.summary_md = "## Goal\nNo DDL\n\n## Acceptance Criteria\n- Submit should fail"
                no_due.status = "summary_ready"
                db.commit()
            finally:
                db.close()
            r = alice.post(f"/api/requirements/{no_due_id}/submit")
            expect(400, r.status_code, r.text)

            r = alice.post(
                f"/api/requirements/{req_id}/attachments",
                files={"file": ("note.txt", b"hello", "text/plain")},
            )
            expect(200, r.status_code, r.text)
            attachment_id = r.json()["id"]

            large_parseable = b"x" * (8 * 1024 * 1024 + 1)
            r = alice.post(
                f"/api/requirements/{req_id}/attachments",
                files={"file": ("large.txt", large_parseable, "text/plain")},
            )
            expect(200, r.status_code, r.text)
            assert r.json()["has_parsed_text"] is False, r.text

            r = bob.get(f"/api/requirements/{req_id}/attachments")
            expect(403, r.status_code, r.text)
            r = bob.get(f"/api/requirements/{req_id}")
            expect(403, r.status_code, r.text)
            r = bob.get(f"/api/requirements/{req_id}/chat/messages")
            expect(403, r.status_code, r.text)
            r = bob.get(f"/api/requirements/{req_id}/comments")
            expect(403, r.status_code, r.text)
            r = bob.get(f"/api/requirements/{req_id}/activity")
            expect(403, r.status_code, r.text)
            r = bob.get(f"/api/requirements?project_id={project_id}")
            expect(200, r.status_code, r.text)
            assert req_id not in {item["id"] for item in r.json()}, r.text

            r = alice.patch(f"/api/requirements/{req_id}/status", json={"status": "ready"})
            expect(400, r.status_code, r.text)

            db = SessionLocal()
            try:
                req = db.query(Requirement).filter(Requirement.id == req_id).one()
                req.title = "Smoke artifact"
                req.summary_md = "## Background\nSmoke test\n\n## Acceptance Criteria\n- Pass"
                req.status = "summary_ready"
                db.commit()
            finally:
                db.close()

            r = alice.post(f"/api/requirements/{req_id}/submit")
            expect(200, r.status_code, r.text)
            r = alice.get("/api/calendar/events")
            expect(200, r.status_code, r.text)
            assert any(e["requirement_id"] == req_id for e in r.json()), r.text
            r = alice.get("/api/calendar/events", params={
                "start": datetime.now(timezone.utc).isoformat(),
                "end": (datetime.now(timezone.utc) + timedelta(days=5)).isoformat(),
            })
            expect(200, r.status_code, r.text)
            assert any(e["requirement_id"] == req_id for e in r.json()), r.text

            overlap_start = datetime.now(timezone.utc) + timedelta(days=20)
            overlap_end = overlap_start + timedelta(days=7)
            r = alice.post("/api/calendar/events", json={
                "title": "跨范围事件",
                "project_id": project_id,
                "start_at": (overlap_end - timedelta(days=1)).isoformat(),
                "end_at": (overlap_end + timedelta(days=1)).isoformat(),
                "participant_user_ids": [alice_id],
            })
            expect(201, r.status_code, r.text)
            overlap_event_id = r.json()["id"]
            r = alice.get("/api/calendar/events", params={
                "start": overlap_start.isoformat(),
                "end": overlap_end.isoformat(),
            })
            expect(200, r.status_code, r.text)
            assert any(e["id"] == overlap_event_id for e in r.json()), r.text

            db = SessionLocal()
            try:
                mine_start = datetime.now(timezone.utc) + timedelta(days=40)
                for idx in range(501):
                    db.add(ScheduleEvent(
                        project_id=project_id,
                        created_by_user_id=bob_id,
                        title=f"noise-{idx}",
                        event_type="custom",
                        start_at=mine_start + timedelta(minutes=idx),
                        end_at=mine_start + timedelta(minutes=idx + 1),
                        participant_user_ids_json=encode_participants([bob_id]),
                    ))
                mine_event = ScheduleEvent(
                    project_id=project_id,
                    created_by_user_id=bob_id,
                    title="mine-after-limit",
                    event_type="custom",
                    start_at=mine_start + timedelta(minutes=600),
                    end_at=mine_start + timedelta(minutes=601),
                    participant_user_ids_json=encode_participants([alice_id]),
                )
                db.add(mine_event)
                db.commit()
                mine_event_id = mine_event.id
            finally:
                db.close()
            r = alice.get("/api/calendar/events", params={
                "mine": "true",
                "start": mine_start.isoformat(),
                "end": (mine_start + timedelta(minutes=700)).isoformat(),
            })
            expect(200, r.status_code, r.text)
            assert any(e["id"] == mine_event_id for e in r.json()), r.text

            r = bob.get(f"/api/requirements/{req_id}")
            expect(200, r.status_code, r.text)
            r = bob.get(f"/api/requirements/{req_id}/attachments")
            expect(200, r.status_code, r.text)
            r = bob.get(f"/api/files/{attachment_id}")
            expect(200, r.status_code, r.text)
            r = bob.get(f"/api/requirements/{req_id}/sync-manifest")
            expect(403, r.status_code, r.text)
            r = bob.get(f"/api/requirements/{req_id}/sync-manifest", headers=bob_local)
            expect(200, r.status_code, r.text)
            r = bob.post(f"/api/requirements/{req_id}/sync-ack")
            expect(403, r.status_code, r.text)
            r = bob.post(f"/api/requirements/{req_id}/sync-ack", headers=bob_local)
            expect(200, r.status_code, r.text)

            r = bob.post(f"/api/requirements/{req_id}/claim")
            expect(403, r.status_code, r.text)
            r = bob.post(f"/api/requirements/{req_id}/claim", headers=bob_local)
            expect(200, r.status_code, r.text)
            r = bob.get(f"/api/requirements/{req_id}/assignees")
            expect(200, r.status_code, r.text)
            assert any(a["user_id"] == bob_id and a["role"] == "lead" for a in r.json()), r.text
            r = bob.post(f"/api/requirements/{req_id}/sync-ack", headers=bob_local)
            expect(200, r.status_code, r.text)
            r = bob.patch(f"/api/requirements/{req_id}/status", json={"status": "doing"})
            expect(403, r.status_code, r.text)
            r = bob.patch(f"/api/requirements/{req_id}/status", json={"status": "doing"}, headers=bob_local)
            expect(200, r.status_code, r.text)
            r = bob.post(f"/api/client-devices/{bob_device_id}/revoke")
            expect(200, r.status_code, r.text)

            r = alice.patch(f"/api/requirements/{req_id}/status", json={"status": "cancelled"})
            expect(200, r.status_code, r.text)

            r = alice.post(
                f"/api/requirements/{req_id}/attachments",
                files={"file": ("late.txt", b"late", "text/plain")},
            )
            expect(403, r.status_code, r.text)

            r = alice.post(
                f"/api/projects/{project_id}/requirements",
                json={
                    "raw_description": "Assigned group delivery",
                    "priority": "high",
                    "lead_user_id": bob_id,
                    "collaborator_user_ids": [carl_id],
                    "due_at": due,
                },
            )
            expect(201, r.status_code, r.text)
            assigned_id = r.json()["id"]
            assert any(a["user_id"] == bob_id and a["role"] == "lead" for a in r.json()["assignees"]), r.text
            assert any(a["user_id"] == carl_id and a["role"] == "collaborator" for a in r.json()["assignees"]), r.text

            r = bob.get(f"/api/requirements/{assigned_id}")
            expect(200, r.status_code, r.text)
            r = carl.get(f"/api/requirements/{assigned_id}")
            expect(200, r.status_code, r.text)
            r = dana.get(f"/api/requirements/{assigned_id}")
            expect(403, r.status_code, r.text)

            r = alice.post(
                f"/api/requirements/{assigned_id}/attachments",
                files={"file": ("assigned.txt", b"assigned hello", "text/plain")},
            )
            expect(200, r.status_code, r.text)
            assigned_attachment_id = r.json()["id"]

            db = SessionLocal()
            try:
                req = db.query(Requirement).filter(Requirement.id == assigned_id).one()
                req.title = "Assigned group delivery"
                req.summary_md = "## Goal\nAssigned group delivery\n\n## Acceptance Criteria\n- Multiple workers can deliver"
                req.status = "summary_ready"
                db.commit()
            finally:
                db.close()

            r = alice.post(f"/api/requirements/{assigned_id}/submit")
            expect(200, r.status_code, r.text)

            r = alice.get(f"/api/requirements/{assigned_id}/workspaces")
            expect(200, r.status_code, r.text)
            workspaces = r.json()
            assert {w["user_id"] for w in workspaces} == {bob_id, carl_id}, r.text
            carl_workspace = next(w for w in workspaces if w["user_id"] == carl_id)
            r = dana.get(f"/api/requirements/{assigned_id}/workspaces")
            expect(403, r.status_code, r.text)
            r = carl.patch(
                f"/api/requirements/{assigned_id}/workspaces/me",
                json={"phase": "Smoke doing", "progress_percent": 42, "status_note": "halfway", "blocked_reason": "waiting for smoke"},
                headers=carl_local,
            )
            expect(200, r.status_code, r.text)
            assert r.json()["progress_percent"] == 42 and r.json()["blocked_reason"], r.text
            r = carl.post(f"/api/requirements/{assigned_id}/workspaces/me/items", json={"title": "write smoke item"}, headers=carl_local)
            expect(201, r.status_code, r.text)
            item_id = r.json()["id"]
            r = carl.patch(f"/api/workspace-items/{item_id}", json={"status": "done"}, headers=carl_local)
            expect(200, r.status_code, r.text)
            assert r.json()["status"] == "done", r.text
            r = carl.post(f"/api/requirements/{assigned_id}/workspaces/me/updates", json={"body": "workspace smoke update"}, headers=carl_local)
            expect(201, r.status_code, r.text)
            r = bob.patch(f"/api/workspace-items/{item_id}", json={"status": "todo"}, headers=bob_local)
            expect(403, r.status_code, r.text)

            for client in (bob, carl, dana):
                r = client.get(f"/api/requirements/{assigned_id}")
                expect(200, r.status_code, r.text)
                r = client.get(f"/api/requirements/{assigned_id}/attachments")
                expect(200, r.status_code, r.text)
                r = client.get(f"/api/files/{assigned_attachment_id}")
                expect(200, r.status_code, r.text)

            r = dana.post(f"/api/requirements/{assigned_id}/claim", headers=dana_local)
            expect(403, r.status_code, r.text)
            r = carl.post(f"/api/requirements/{assigned_id}/claim")
            expect(403, r.status_code, r.text)
            r = carl.post(f"/api/requirements/{assigned_id}/claim", headers=dana_local)
            expect(403, r.status_code, r.text)
            r = carl.post(f"/api/requirements/{assigned_id}/claim", headers=carl_local)
            expect(200, r.status_code, r.text)
            r = carl.patch(f"/api/requirements/{assigned_id}/status", json={"status": "doing"})
            expect(403, r.status_code, r.text)
            r = carl.patch(f"/api/requirements/{assigned_id}/status", json={"status": "doing"}, headers=carl_local)
            expect(200, r.status_code, r.text)

            r = dana.post(
                f"/api/requirements/{assigned_id}/delivery/init",
                json={"filename": "dana.zip", "total_size": 1, "total_chunks": 1},
                headers=dana_local,
            )
            expect(403, r.status_code, r.text)
            r = carl.post(
                f"/api/requirements/{assigned_id}/delivery/init",
                json={"filename": "carl.zip", "total_size": 1, "total_chunks": 1},
                headers=carl_local,
            )
            expect(200, r.status_code, r.text)

            r = alice.put(
                f"/api/requirements/{assigned_id}/assignees",
                json={"lead_user_id": bob_id, "collaborator_user_ids": [carl_id, dana_id]},
            )
            expect(200, r.status_code, r.text)
            assert any(a["user_id"] == dana_id and a["role"] == "collaborator" for a in r.json()), r.text
            r = alice.get(f"/api/requirements/{assigned_id}/workspaces")
            expect(200, r.status_code, r.text)
            assert {w["user_id"] for w in r.json()} == {bob_id, carl_id, dana_id}, r.text
            r = dana.post(
                f"/api/requirements/{assigned_id}/delivery/init",
                json={"filename": "dana.zip", "total_size": 1, "total_chunks": 1},
                headers=dana_local,
            )
            expect(200, r.status_code, r.text)
            r = carl.get(f"/api/requirements/{assigned_id}/sync-manifest", headers=carl_local)
            expect(200, r.status_code, r.text)
            assert any(w["nickname"] == "carl" for w in r.json()["workspaces"]), r.text

            r = alice.patch(
                f"/api/requirements/{assigned_id}/planning",
                json={"estimate_hours": 6, "estimate_confidence": "medium", "planning_note": "smoke planning note"},
            )
            expect(200, r.status_code, r.text)
            assert r.json()["estimate_hours"] == 6, r.text
            r = alice.post(f"/api/requirements/{assigned_id}/decompositions", json={"stage": "dispatch"})
            expect(200, r.status_code, r.text)
            dispatch_plan_id = r.json()["id"]
            dispatch_job_id = r.json()["job_id"]
            for _ in range(10):
                r = alice.get(f"/api/jobs/{dispatch_job_id}")
                expect(200, r.status_code, r.text)
                if r.json()["status"] in {"succeeded", "failed"}:
                    break
                time.sleep(0.1)
            assert r.json()["status"] == "succeeded", r.text
            r = alice.get(f"/api/requirements/{assigned_id}/decompositions")
            expect(200, r.status_code, r.text)
            dispatch_plan = next(p for p in r.json() if p["id"] == dispatch_plan_id)
            assert dispatch_plan["items"], r.text
            r = alice.post(f"/api/decompositions/{dispatch_plan_id}/confirm")
            expect(200, r.status_code, r.text)
            assert r.json()["acceptance_items"], r.text
            r = carl.post(f"/api/requirements/{assigned_id}/decompositions", json={"stage": "worker"})
            expect(403, r.status_code, r.text)
            r = carl.post(f"/api/requirements/{assigned_id}/decompositions", json={"stage": "worker"}, headers=carl_local)
            expect(200, r.status_code, r.text)
            worker_plan_id = r.json()["id"]
            worker_job_id = r.json()["job_id"]
            for _ in range(10):
                r = carl.get(f"/api/jobs/{worker_job_id}")
                expect(200, r.status_code, r.text)
                if r.json()["status"] in {"succeeded", "failed"}:
                    break
                time.sleep(0.1)
            assert r.json()["status"] == "succeeded", r.text
            r = carl.post(f"/api/decompositions/{worker_plan_id}/confirm")
            expect(403, r.status_code, r.text)
            r = carl.post(f"/api/decompositions/{worker_plan_id}/confirm", headers=carl_local)
            expect(200, r.status_code, r.text)
            assert r.json()["workspace_items"], r.text
            r = carl.get(f"/api/requirements/{assigned_id}/sync-manifest", headers=carl_local)
            expect(200, r.status_code, r.text)
            assert r.json()["acceptance_items"] and r.json()["task_plans"], r.text

            db = SessionLocal()
            try:
                alice_user = db.query(User).filter(User.id == alice_id).first()
                assert alice_user is not None
                alice_user.is_admin = True
                db.commit()
            finally:
                db.close()

            r = alice.post("/api/knowledge/reindex", json={})
            expect(200, r.status_code, r.text)
            r = alice.get("/api/knowledge/search", params={"q": "Assigned group delivery", "project_id": project_id})
            expect(200, r.status_code, r.text)
            assert r.json()["hits"], r.text
            r = alice.post("/api/knowledge/ask", json={"question": "Assigned group delivery 的验收标准是什么？", "project_id": project_id})
            expect(200, r.status_code, r.text)
            run_id = r.json()["id"]
            for _ in range(10):
                r = alice.get(f"/api/knowledge/runs/{run_id}")
                expect(200, r.status_code, r.text)
                if r.json()["status"] in {"succeeded", "failed"}:
                    break
                time.sleep(0.1)
            assert r.json()["status"] == "succeeded" and r.json()["citations"], r.text

            r = alice.get("/api/planning/workload", params={"project_id": project_id})
            expect(200, r.status_code, r.text)
            assert any(row["user_id"] == carl_id and row["task_count"] >= 1 for row in r.json()), r.text
            r = bob.get("/api/notifications", params={"status": "unread"})
            expect(200, r.status_code, r.text)
            assert any(n["type"] in {"assigned", "due_soon", "due_changed"} for n in r.json()), r.text
            notification_id = r.json()[0]["id"]
            r = bob.post(f"/api/notifications/{notification_id}/read")
            expect(200, r.status_code, r.text)
            assert r.json()["read_at"], r.text
            r = alice.get("/api/project-health")
            expect(200, r.status_code, r.text)
            assert any(p["project_id"] == project_id for p in r.json()), r.text
            r = alice.get(f"/api/projects/{project_id}/health")
            expect(200, r.status_code, r.text)
            assert "score" in r.json() and "risks" in r.json(), r.text

            def upload_delivery(client, req_id_for_delivery: str, headers: dict[str, str], filename: str, payload: bytes) -> None:
                r = client.post(
                    f"/api/requirements/{req_id_for_delivery}/delivery/init",
                    json={"filename": filename, "total_size": len(payload), "total_chunks": 1},
                    headers=headers,
                )
                expect(200, r.status_code, r.text)
                delivery_upload_id = r.json()["upload_id"]
                r = client.put(
                    f"/api/requirements/{req_id_for_delivery}/delivery/{delivery_upload_id}/chunk/0",
                    content=payload,
                    headers={**headers, "Content-Type": "application/octet-stream"},
                )
                expect(200, r.status_code, r.text)
                r = client.post(f"/api/requirements/{req_id_for_delivery}/delivery/{delivery_upload_id}/finalize", headers=headers)
                expect(200, r.status_code, r.text)

            r = alice.post(
                f"/api/projects/{project_id}/requirements",
                json={
                    "raw_description": "Revision delivery doc freshness",
                    "priority": "normal",
                    "lead_user_id": bob_id,
                    "due_at": due,
                },
            )
            expect(201, r.status_code, r.text)
            revision_delivery_id = r.json()["id"]
            db = SessionLocal()
            try:
                req = db.query(Requirement).filter(Requirement.id == revision_delivery_id).one()
                req.title = "Revision delivery doc freshness"
                req.summary_md = "## Goal\nMake every delivery round wait for its own doc."
                req.status = "summary_ready"
                db.commit()
            finally:
                db.close()
            r = alice.post(f"/api/requirements/{revision_delivery_id}/submit")
            expect(200, r.status_code, r.text)
            bob_revision_local, _ = register_device(bob, "bob-revision")
            r = bob.post(f"/api/requirements/{revision_delivery_id}/claim", headers=bob_revision_local)
            expect(200, r.status_code, r.text)
            r = bob.patch(f"/api/requirements/{revision_delivery_id}/status", json={"status": "doing"}, headers=bob_revision_local)
            expect(200, r.status_code, r.text)
            upload_delivery(bob, revision_delivery_id, bob_revision_local, "round1.zip", zip_bytes("round1.txt", b"first delivery"))
            for _ in range(20):
                r = alice.get(f"/api/requirements/{revision_delivery_id}")
                expect(200, r.status_code, r.text)
                if r.json()["status"] == "delivered" and r.json()["delivery_doc_ready_at"]:
                    break
                time.sleep(0.1)
            first_ready_at = r.json()["delivery_doc_ready_at"]
            assert r.json()["status"] == "delivered" and first_ready_at, r.text
            r = alice.post(f"/api/requirements/{revision_delivery_id}/revisions", json={"reason_md": "请补一轮返工交付"})
            expect(200, r.status_code, r.text)
            r = alice.get(f"/api/requirements/{revision_delivery_id}/workspaces")
            expect(200, r.status_code, r.text)
            assert any(
                w["user_id"] == bob_id and w["phase"] == "返工中" and w["progress_percent"] == 60
                for w in r.json()
            ), r.text
            upload_delivery(bob, revision_delivery_id, bob_revision_local, "round2.zip", zip_bytes("round2.txt", b"second delivery"))
            r = alice.get(f"/api/requirements/{revision_delivery_id}")
            expect(200, r.status_code, r.text)
            assert r.json()["status"] == "delivery_doc_pending", r.text
            assert r.json()["delivery_doc_ready_at"] is None, "new delivery round leaked old ready timestamp"
            r = alice.get(f"/api/requirements/{revision_delivery_id}/workspaces")
            expect(200, r.status_code, r.text)
            assert any(
                w["user_id"] == bob_id and w["phase"] == "整理交付" and w["progress_percent"] == 85
                for w in r.json()
            ), r.text
            for _ in range(20):
                r = alice.get(f"/api/requirements/{revision_delivery_id}")
                expect(200, r.status_code, r.text)
                if r.json()["status"] == "delivered" and r.json()["delivery_doc_ready_at"]:
                    break
                time.sleep(0.1)
            assert r.json()["status"] == "delivered" and r.json()["delivery_doc_ready_at"], r.text
            r = alice.get(f"/api/requirements/{revision_delivery_id}/workspaces")
            expect(200, r.status_code, r.text)
            assert any(
                w["user_id"] == bob_id and w["phase"] == "待验收" and w["progress_percent"] == 90
                for w in r.json()
            ), r.text

            db = SessionLocal()
            try:
                recovery_req = Requirement(
                    code="SMOKE-RECOVER-DOC",
                    project_id=project_id,
                    submitter_user_id=alice_id,
                    claimed_by_user_id=bob_id,
                    claimed_by_nickname="bob",
                    title="Recovery replaces placeholder delivery doc",
                    raw_description="Recovery must not preserve placeholder docs.",
                    summary_md="## Goal\nRecovery replaces placeholder delivery docs.",
                    status="delivery_doc_pending",
                    priority="normal",
                    delivered_at=datetime.now(timezone.utc).replace(tzinfo=None),
                )
                db.add(recovery_req)
                db.flush()
                recovery_delivery = Delivery(
                    requirement_id=recovery_req.id,
                    round=1,
                    package_path=str(root / "recovery-delivery.zip"),
                    package_size=1,
                    package_sha256="0" * 64,
                    file_count=1,
                    delivery_doc_md=delivery_upload_router.DELIVERY_DOC_PLACEHOLDER,
                    submitted_by_nickname="bob",
                )
                db.add(recovery_delivery)
                db.commit()
                recovery_req_id = recovery_req.id
                recovery_delivery_id = recovery_delivery.id
            finally:
                db.close()
            recovered_doc = "## Recovered delivery doc\n\nOK"
            asyncio.run(delivery_upload_router._recover_stranded_delivery(recovery_delivery_id, recovered_doc))
            db = SessionLocal()
            try:
                recovered_req = db.query(Requirement).filter(Requirement.id == recovery_req_id).one()
                recovered_delivery = db.query(Delivery).filter(Delivery.id == recovery_delivery_id).one()
                assert recovered_req.status == "delivered" and recovered_req.delivery_doc_ready_at, recovered_req.status
                assert recovered_delivery.delivery_doc_md == recovered_doc, recovered_delivery.delivery_doc_md
            finally:
                db.close()

            db = SessionLocal()
            try:
                startup_req = Requirement(
                    code="SMOKE-STARTUP-RECOVER",
                    project_id=project_id,
                    submitter_user_id=alice_id,
                    claimed_by_user_id=bob_id,
                    claimed_by_nickname="bob",
                    title="Startup recovery replaces placeholder delivery doc",
                    raw_description="Startup recovery must not leave a fake-ready placeholder.",
                    summary_md="## Goal\nStartup recovery replaces placeholder docs.",
                    status="delivery_doc_pending",
                    priority="normal",
                    delivered_at=datetime.now(timezone.utc).replace(tzinfo=None),
                )
                db.add(startup_req)
                db.flush()
                db.add(RequirementAssignment(
                    requirement_id=startup_req.id,
                    user_id=bob_id,
                    role="lead",
                    assigned_by_user_id=alice_id,
                ))
                startup_delivery = Delivery(
                    requirement_id=startup_req.id,
                    round=1,
                    package_path=str(root / "startup-recovery-delivery.zip"),
                    package_size=1,
                    package_sha256="f" * 64,
                    file_count=1,
                    delivery_doc_md=delivery_upload_router.DELIVERY_DOC_PLACEHOLDER,
                    submitted_by_nickname="bob",
                )
                db.add(startup_delivery)
                db.commit()
                startup_req_id = startup_req.id
                startup_delivery_id = startup_delivery.id
            finally:
                db.close()
            startup_events: list[tuple[str, str, dict]] = []
            old_startup_publish = delivery_upload_router.bus.publish

            async def _record_startup_publish(topic: str, event: str, payload: dict) -> None:
                startup_events.append((topic, event, payload))

            delivery_upload_router.bus.publish = _record_startup_publish
            try:
                asyncio.run(_resume_stuck_jobs())
            finally:
                delivery_upload_router.bus.publish = old_startup_publish
            db = SessionLocal()
            try:
                startup_req = db.query(Requirement).filter(Requirement.id == startup_req_id).one()
                startup_delivery = db.query(Delivery).filter(Delivery.id == startup_delivery_id).one()
                startup_notifications = db.query(Notification).filter(
                    Notification.requirement_id == startup_req_id,
                    Notification.user_id == alice_id,
                    Notification.type == "requirement.delivered",
                ).all()
                startup_workspace = db.query(RequirementWorkspace).filter(
                    RequirementWorkspace.requirement_id == startup_req_id,
                    RequirementWorkspace.user_id == bob_id,
                ).one()
                assert startup_req.status == "delivered" and startup_req.delivery_doc_ready_at, startup_req.status
                assert startup_delivery.delivery_doc_md != delivery_upload_router.DELIVERY_DOC_PLACEHOLDER
                assert "交付文档生成未完成" in startup_delivery.delivery_doc_md
                assert any("等你验收" in n.title for n in startup_notifications), [n.title for n in startup_notifications]
                assert startup_workspace.phase == "待验收" and startup_workspace.progress_percent == 90
                assert any(
                    event == "delivery.doc_ready"
                    and payload.get("requirement_id") == startup_req_id
                    and payload.get("delivery_id") == startup_delivery_id
                    for _topic, event, payload in startup_events
                ), startup_events
                assert any(
                    event == "requirement.updated"
                    and payload.get("status") == "delivered"
                    and (_topic == f"req:{startup_req_id}" or payload.get("requirement_id") == startup_req_id)
                    for _topic, event, payload in startup_events
                ), startup_events
            finally:
                db.close()

            delivered_events: list[tuple[str, str, dict]] = []
            old_publish = delivery_upload_router.bus.publish

            async def _record_delivery_publish(topic: str, event: str, payload: dict) -> None:
                delivered_events.append((topic, event, payload))

            delivery_upload_router.bus.publish = _record_delivery_publish
            try:
                db = SessionLocal()
                try:
                    cancelled_finalize_req = Requirement(
                        code="SMOKE-CANCEL-FINALIZE",
                        project_id=project_id,
                        submitter_user_id=alice_id,
                        claimed_by_user_id=bob_id,
                        claimed_by_nickname="bob",
                        title="Cancelled finalize must not publish delivered",
                        raw_description="Cancelled requirements should not emit delivered SSE.",
                        summary_md="## Goal\nNo delivered event after cancellation.",
                        status="cancelled",
                        priority="normal",
                    )
                    db.add(cancelled_finalize_req)
                    db.flush()
                    cancelled_finalize_delivery = Delivery(
                        requirement_id=cancelled_finalize_req.id,
                        round=1,
                        package_path=str(root / "cancel-finalize.zip"),
                        package_size=1,
                        package_sha256="1" * 64,
                        file_count=1,
                        delivery_doc_md=delivery_upload_router.DELIVERY_DOC_PLACEHOLDER,
                        submitted_by_nickname="bob",
                    )
                    db.add(cancelled_finalize_delivery)
                    cancelled_recover_req = Requirement(
                        code="SMOKE-CANCEL-RECOVER",
                        project_id=project_id,
                        submitter_user_id=alice_id,
                        claimed_by_user_id=bob_id,
                        claimed_by_nickname="bob",
                        title="Cancelled recovery must not publish delivered",
                        raw_description="Recovery should not emit delivered SSE after cancellation.",
                        summary_md="## Goal\nNo recovered delivered event after cancellation.",
                        status="cancelled",
                        priority="normal",
                    )
                    db.add(cancelled_recover_req)
                    db.flush()
                    cancelled_recover_delivery = Delivery(
                        requirement_id=cancelled_recover_req.id,
                        round=1,
                        package_path=str(root / "cancel-recover.zip"),
                        package_size=1,
                        package_sha256="2" * 64,
                        file_count=1,
                        delivery_doc_md=delivery_upload_router.DELIVERY_DOC_PLACEHOLDER,
                        submitted_by_nickname="bob",
                    )
                    db.add(cancelled_recover_delivery)
                    db.commit()
                    cancelled_finalize_req_id = cancelled_finalize_req.id
                    cancelled_finalize_delivery_id = cancelled_finalize_delivery.id
                    cancelled_recover_req_id = cancelled_recover_req.id
                    cancelled_recover_delivery_id = cancelled_recover_delivery.id
                finally:
                    db.close()

                asyncio.run(delivery_upload_router._finalize_doc(
                    cancelled_finalize_delivery_id,
                    "Cancelled finalize must not publish delivered",
                    "No delivered event after cancellation.",
                    root / "cancel-finalize.zip",
                    [],
                ))
                asyncio.run(delivery_upload_router._recover_stranded_delivery(
                    cancelled_recover_delivery_id,
                    "## Cancelled recovery fallback\n\nOK",
                ))
                db = SessionLocal()
                try:
                    assert db.query(Requirement).filter(Requirement.id == cancelled_finalize_req_id).one().status == "cancelled"
                    assert db.query(Requirement).filter(Requirement.id == cancelled_recover_req_id).one().status == "cancelled"
                finally:
                    db.close()
                cancelled_req_ids = {cancelled_finalize_req_id, cancelled_recover_req_id}
                def _is_cancelled_req_event(topic: str, payload: dict) -> bool:
                    return payload.get("requirement_id") in cancelled_req_ids or topic in {f"req:{rid}" for rid in cancelled_req_ids}

                assert not any(
                    event == "delivery.doc_ready" and _is_cancelled_req_event(topic, payload)
                    for topic, event, payload in delivered_events
                ), delivered_events
                assert not any(
                    event == "requirement.updated"
                    and payload.get("status") == "delivered"
                    and _is_cancelled_req_event(topic, payload)
                    for topic, event, payload in delivered_events
                ), delivered_events

                stale_req_ids: set[str] = set()
                db = SessionLocal()
                try:
                    stale_recover_req = Requirement(
                        code="SMOKE-STALE-RECOVER",
                        project_id=project_id,
                        submitter_user_id=alice_id,
                        claimed_by_user_id=bob_id,
                        claimed_by_nickname="bob",
                        title="Old recovery must not finish newer round",
                        raw_description="Old recovery should not mark a newer pending round delivered.",
                        summary_md="## Goal\nOld recovery does not complete new round.",
                        status="delivery_doc_pending",
                        priority="normal",
                    )
                    db.add(stale_recover_req)
                    db.flush()
                    old_recover_delivery = Delivery(
                        requirement_id=stale_recover_req.id,
                        round=1,
                        package_path=str(root / "stale-recover-old.zip"),
                        package_size=1,
                        package_sha256="3" * 64,
                        file_count=1,
                        delivery_doc_md=delivery_upload_router.DELIVERY_DOC_PLACEHOLDER,
                        submitted_by_nickname="bob",
                    )
                    new_recover_delivery = Delivery(
                        requirement_id=stale_recover_req.id,
                        round=2,
                        package_path=str(root / "stale-recover-new.zip"),
                        package_size=1,
                        package_sha256="4" * 64,
                        file_count=1,
                        delivery_doc_md=delivery_upload_router.DELIVERY_DOC_PLACEHOLDER,
                        submitted_by_nickname="bob",
                    )
                    db.add_all([old_recover_delivery, new_recover_delivery])

                    stale_finalize_req = Requirement(
                        code="SMOKE-STALE-FINALIZE",
                        project_id=project_id,
                        submitter_user_id=alice_id,
                        claimed_by_user_id=bob_id,
                        claimed_by_nickname="bob",
                        title="Old finalize must not finish newer round",
                        raw_description="Old finalize should not mark a newer pending round delivered.",
                        summary_md="## Goal\nOld finalize does not complete new round.",
                        status="delivery_doc_pending",
                        priority="normal",
                    )
                    db.add(stale_finalize_req)
                    db.flush()
                    old_finalize_delivery = Delivery(
                        requirement_id=stale_finalize_req.id,
                        round=1,
                        package_path=str(root / "stale-finalize-old.zip"),
                        package_size=1,
                        package_sha256="5" * 64,
                        file_count=1,
                        delivery_doc_md=delivery_upload_router.DELIVERY_DOC_PLACEHOLDER,
                        submitted_by_nickname="bob",
                    )
                    new_finalize_delivery = Delivery(
                        requirement_id=stale_finalize_req.id,
                        round=2,
                        package_path=str(root / "stale-finalize-new.zip"),
                        package_size=1,
                        package_sha256="6" * 64,
                        file_count=1,
                        delivery_doc_md=delivery_upload_router.DELIVERY_DOC_PLACEHOLDER,
                        submitted_by_nickname="bob",
                    )
                    db.add_all([old_finalize_delivery, new_finalize_delivery])
                    db.commit()
                    stale_recover_req_id = stale_recover_req.id
                    old_recover_delivery_id = old_recover_delivery.id
                    stale_finalize_req_id = stale_finalize_req.id
                    old_finalize_delivery_id = old_finalize_delivery.id
                    stale_req_ids.update({stale_recover_req_id, stale_finalize_req_id})
                finally:
                    db.close()

                delivered_events.clear()
                asyncio.run(delivery_upload_router._recover_stranded_delivery(
                    old_recover_delivery_id,
                    "## Old recovery fallback\n\nSHOULD NOT FINISH NEW ROUND",
                ))
                asyncio.run(delivery_upload_router._finalize_doc(
                    old_finalize_delivery_id,
                    "Old finalize must not finish newer round",
                    "Old finalize should not mark a newer pending round delivered.",
                    root / "stale-finalize-old.zip",
                    [],
                ))
                db = SessionLocal()
                try:
                    assert db.query(Requirement).filter(Requirement.id == stale_recover_req_id).one().status == "delivery_doc_pending"
                    assert db.query(Requirement).filter(Requirement.id == stale_finalize_req_id).one().status == "delivery_doc_pending"
                finally:
                    db.close()
                assert not any(
                    event == "delivery.doc_ready"
                    and (payload.get("requirement_id") in stale_req_ids or topic in {f"req:{rid}" for rid in stale_req_ids})
                    for topic, event, payload in delivered_events
                ), delivered_events
                assert not any(
                    event == "requirement.updated"
                    and payload.get("status") == "delivered"
                    and (payload.get("requirement_id") in stale_req_ids or topic in {f"req:{rid}" for rid in stale_req_ids})
                    for topic, event, payload in delivered_events
                ), delivered_events

                from services import lifecycle
                old_flush_status_notifications = lifecycle.flush_status_notifications

                async def _accept_during_delivery_publish(_pending) -> None:
                    db = SessionLocal()
                    try:
                        req = db.query(Requirement).filter(Requirement.id == delayed_delivered_req_id).one()
                        req.status = "accepted"
                        db.commit()
                    finally:
                        db.close()

                async def _cancel_during_pending_publish(_pending) -> None:
                    db = SessionLocal()
                    try:
                        req = db.query(Requirement).filter(Requirement.id == delayed_pending_req_id).one()
                        req.status = "cancelled"
                        db.commit()
                    finally:
                        db.close()

                db = SessionLocal()
                try:
                    delayed_delivered_req = Requirement(
                        code="SMOKE-DELAYED-DELIVERED",
                        project_id=project_id,
                        submitter_user_id=alice_id,
                        claimed_by_user_id=bob_id,
                        claimed_by_nickname="bob",
                        title="Delayed delivered publish must recheck status",
                        raw_description="Accepting during flush should suppress stale delivered SSE.",
                        summary_md="## Goal\nNo stale delivered event after accept.",
                        status="delivery_doc_pending",
                        priority="normal",
                    )
                    db.add(delayed_delivered_req)
                    db.flush()
                    delayed_delivery = Delivery(
                        requirement_id=delayed_delivered_req.id,
                        round=1,
                        package_path=str(root / "delayed-delivered.zip"),
                        package_size=1,
                        package_sha256="7" * 64,
                        file_count=1,
                        delivery_doc_md=delivery_upload_router.DELIVERY_DOC_PLACEHOLDER,
                        submitted_by_nickname="bob",
                    )
                    db.add(delayed_delivery)
                    delayed_pending_req = Requirement(
                        code="SMOKE-DELAYED-PENDING",
                        project_id=project_id,
                        submitter_user_id=alice_id,
                        claimed_by_user_id=bob_id,
                        claimed_by_nickname="bob",
                        title="Delayed pending publish must recheck status",
                        raw_description="Cancelling during flush should suppress stale pending SSE.",
                        summary_md="## Goal\nNo stale pending event after cancel.",
                        status="delivery_doc_pending",
                        priority="normal",
                    )
                    db.add(delayed_pending_req)
                    db.commit()
                    delayed_delivered_req_id = delayed_delivered_req.id
                    delayed_delivery_id = delayed_delivery.id
                    delayed_pending_req_id = delayed_pending_req.id
                finally:
                    db.close()

                try:
                    delivered_events.clear()
                    lifecycle.flush_status_notifications = _accept_during_delivery_publish
                    asyncio.run(delivery_upload_router._finalize_doc(
                        delayed_delivery_id,
                        "Delayed delivered publish must recheck status",
                        "Accepting during flush should suppress stale delivered SSE.",
                        root / "delayed-delivered.zip",
                        [],
                    ))
                    assert not any(
                        event == "requirement.updated"
                        and payload.get("status") == "delivered"
                        and (payload.get("requirement_id") == delayed_delivered_req_id or topic == f"req:{delayed_delivered_req_id}")
                        for topic, event, payload in delivered_events
                    ), delivered_events
                    db = SessionLocal()
                    try:
                        assert db.query(Requirement).filter(Requirement.id == delayed_delivered_req_id).one().status == "accepted"
                    finally:
                        db.close()

                    delivered_events.clear()
                    db = SessionLocal()
                    try:
                        lifecycle.flush_status_notifications = _cancel_during_pending_publish
                        asyncio.run(delivery_upload_router._publish_requirement_status_if_current(
                            db,
                            delayed_pending_req_id,
                            "delivery_doc_pending",
                            [],
                        ))
                    finally:
                        db.close()
                    assert not any(
                        event == "requirement.updated"
                        and payload.get("status") == "delivery_doc_pending"
                        and (payload.get("requirement_id") == delayed_pending_req_id or topic == f"req:{delayed_pending_req_id}")
                        for topic, event, payload in delivered_events
                    ), delivered_events
                finally:
                    lifecycle.flush_status_notifications = old_flush_status_notifications
            finally:
                delivery_upload_router.bus.publish = old_publish

            r = alice.get("/api/voice/voices")
            expect(200, r.status_code, r.text)
            assert "ready" in r.json(), r.text

            too_large_text_meeting_size = meetings_router.TEXT_MEETING_MAX_BYTES + 1
            r = alice.post(
                f"/api/projects/{project_id}/meetings/upload/init",
                json={
                    "filename": "too-large-meeting.txt",
                    "total_size": too_large_text_meeting_size,
                    "total_chunks": 1,
                    "mime": "text/plain",
                    "title": "Too large meeting",
                },
            )
            expect(413, r.status_code, r.text)
            assert "会议文本" in r.text, r.text
            assert meetings_router._decode_meeting_text("会议编码兼容".encode("gb18030")) == "会议编码兼容"
            try:
                meetings_router._decode_meeting_text(b"\xff\xff\xff")
            except meetings_router.MeetingTranscriptionError as exc:
                assert "编码" in str(exc), str(exc)
            else:
                raise AssertionError("invalid meeting text bytes should fail loudly")

            meeting_body = "会议记录：需求补充，请增加 smoke 会议导出的按钮，并进入需求评估。".encode("utf-8")
            r = alice.post(
                f"/api/projects/{project_id}/meetings/upload/init",
                json={
                    "filename": "meeting.txt",
                    "total_size": len(meeting_body),
                    "total_chunks": 1,
                    "mime": "text/plain",
                    "title": "Smoke meeting",
                },
            )
            expect(200, r.status_code, r.text)
            meeting_upload_id = r.json()["upload_id"]
            r = alice.put(
                f"/api/projects/{project_id}/meetings/upload/{meeting_upload_id}/chunk/0",
                content=meeting_body,
                headers={"Content-Type": "application/octet-stream"},
            )
            expect(200, r.status_code, r.text)
            r = alice.post(f"/api/projects/{project_id}/meetings/upload/{meeting_upload_id}/finalize")
            expect(200, r.status_code, r.text)
            meeting_id = r.json()["id"]
            job_id = r.json()["job_id"]
            for _ in range(20):
                r = alice.get(f"/api/jobs/{job_id}")
                expect(200, r.status_code, r.text)
                if r.json()["status"] in {"succeeded", "failed"}:
                    break
                time.sleep(0.1)
            assert r.json()["status"] == "succeeded", r.text
            r = alice.get(f"/api/meetings/{meeting_id}")
            expect(200, r.status_code, r.text)
            meeting = r.json()
            assert meeting["status"] == "ready" and meeting["minutes_md"], r.text
            actionable = next(i for i in meeting["insights"] if i["kind"] in {"new_requirement", "requirement_change"})
            r = alice.post(f"/api/meeting-insights/{actionable['id']}/confirm")
            expect(200, r.status_code, r.text)
            created_req_id = r.json()["created_requirement_id"]
            assert created_req_id, r.text
            r = alice.post(f"/api/meeting-insights/{actionable['id']}/confirm")
            expect(200, r.status_code, r.text)
            assert r.json()["created_requirement_id"] == created_req_id, r.text
            r = alice.get(f"/api/requirements/{created_req_id}")
            expect(200, r.status_code, r.text)
            assert r.json()["source_meeting_id"] == meeting_id, r.text
            with SessionLocal() as db:
                insight_row = db.get(MeetingInsight, actionable["id"])
                assert insight_row and insight_row.status == "confirmed", "insight did not finish confirmed"
                same_source_count = (
                    db.query(Requirement)
                    .filter(Requirement.source_meeting_id == meeting_id, Requirement.title == actionable["title"])
                    .count()
                )
                assert same_source_count == 1, f"expected one requirement from insight, got {same_source_count}"

            normal_body = "会议记录：只是同步一下文件已经放到网盘。".encode("utf-8")
            r = alice.post(
                f"/api/projects/{project_id}/meetings/upload/init",
                json={"filename": "normal.txt", "total_size": len(normal_body), "total_chunks": 1, "mime": "text/plain"},
            )
            expect(200, r.status_code, r.text)
            normal_upload_id = r.json()["upload_id"]
            r = alice.put(
                f"/api/projects/{project_id}/meetings/upload/{normal_upload_id}/chunk/0",
                content=normal_body,
                headers={"Content-Type": "application/octet-stream"},
            )
            expect(200, r.status_code, r.text)
            r = alice.post(f"/api/projects/{project_id}/meetings/upload/{normal_upload_id}/finalize")
            expect(200, r.status_code, r.text)
            normal_meeting_id = r.json()["id"]
            normal_job_id = r.json()["job_id"]
            for _ in range(20):
                r = alice.get(f"/api/jobs/{normal_job_id}")
                expect(200, r.status_code, r.text)
                if r.json()["status"] in {"succeeded", "failed"}:
                    break
                time.sleep(0.1)
            r = alice.get(f"/api/meetings/{normal_meeting_id}")
            expect(200, r.status_code, r.text)
            normal_insight = r.json()["insights"][0]
            r = alice.post(f"/api/meeting-insights/{normal_insight['id']}/dismiss")
            expect(200, r.status_code, r.text)
            assert r.json()["status"] == "dismissed", r.text

            r = alice.post(
                f"/api/projects/{project_id}/requirements",
                json={"raw_description": "Chunk owner check", "priority": "normal", "due_at": due},
            )
            expect(201, r.status_code, r.text)
            req2_id = r.json()["id"]
            r = alice.post(
                f"/api/requirements/{req2_id}/upload/init",
                json={"filename": "chunk.txt", "total_size": 5, "total_chunks": 1, "mime": "text/plain"},
            )
            expect(200, r.status_code, r.text)
            upload_id = r.json()["upload_id"]
            r = bob.put(
                f"/api/requirements/{req2_id}/upload/{upload_id}/chunk/0",
                content=b"hello",
                headers={"Content-Type": "application/octet-stream"},
            )
            expect(403, r.status_code, r.text)

        engine.dispose()
        print("workflow smoke ok")
    finally:
        shutil.rmtree(root, ignore_errors=True)


if __name__ == "__main__":
    main()
