#!/usr/bin/env python3
"""Publish task-card v1 documents to an OC Chan task-card directory."""

import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import re
import stat
import sys
import tempfile


MAX_CARD_BYTES = 256 * 1024
MAX_DIRECTORY_ENTRIES = 512
MAX_JSON_NODES = 16_384
MAX_JSON_DEPTH = 32
CARD_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
ETAG = re.compile(r"sha256:[0-9a-f]{64}")
SURROGATE = re.compile(r"[\ud800-\udfff]")
STATUSES = (
    "draft", "pending", "ready", "running", "reviewing", "blocked", "paused",
    "failed", "completed", "cancelled", "skipped", "expired", "archived",
)
PRIORITIES = ("P0", "P1", "P2", "P3", "P4")


class CardError(ValueError):
    """An invalid task-card document or store."""


class ConflictError(CardError):
    """The proposed write conflicts with the current document."""


class MissingCardError(CardError):
    """The requested card does not exist."""


def valid_id(value):
    return isinstance(value, str) and CARD_ID.fullmatch(value) is not None


def id_argument(value):
    if not valid_id(value):
        raise argparse.ArgumentTypeError("expected a valid task-card ID")
    return value


def etag_argument(value):
    if not ETAG.fullmatch(value):
        raise argparse.ArgumentTypeError("expected sha256:<64 lowercase hexadecimal digits>")
    return value


def nonblank(value):
    return isinstance(value, str) and bool(value.strip())


def etag(payload):
    return "sha256:" + hashlib.sha256(payload).hexdigest()


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise CardError("duplicate JSON object key")
        if SURROGATE.search(key):
            raise CardError("JSON strings must contain valid Unicode")
        result[key] = value
    return result


def finite_number(value):
    number = float(value)
    if not math.isfinite(number):
        raise CardError("JSON numbers must be finite")
    return number


def json_integer(value):
    number = int(value)
    if number.bit_length() > 64:
        finite_number(value)
    return number


def check_json_budget(document):
    remaining = MAX_JSON_NODES

    def visit(value, depth):
        nonlocal remaining
        remaining -= 1
        if remaining < 0 or depth > MAX_JSON_DEPTH:
            raise CardError(f"JSON allows at most {MAX_JSON_NODES} values and depth {MAX_JSON_DEPTH}")
        if isinstance(value, dict):
            for item in value.values():
                visit(item, depth + 1)
        elif isinstance(value, list):
            for item in value:
                visit(item, depth + 1)
        elif isinstance(value, str) and SURROGATE.search(value):
            raise CardError("JSON strings must contain valid Unicode")

    visit(document, 0)


def validate(payload, expected_id=None):
    try:
        document = json.loads(
            payload.decode("utf-8"), object_pairs_hook=unique_object,
            parse_int=json_integer, parse_float=finite_number, parse_constant=finite_number,
        )
    except (UnicodeError, json.JSONDecodeError, RecursionError) as error:
        raise CardError(f"expected a UTF-8 JSON document: {error}") from error

    if not isinstance(document, dict):
        raise CardError("task card must be a JSON object")
    check_json_budget(document)
    if type(document.get("schema_version")) is not int or document["schema_version"] != 1:
        raise CardError("schema_version must be the integer 1")
    card_id = document.get("id")
    if not valid_id(card_id):
        raise CardError("id must match [A-Za-z0-9][A-Za-z0-9._-]{0,127}")
    if expected_id is not None and card_id != expected_id:
        raise CardError(f"document id must match {expected_id}.json")
    for field in ("title", "objective"):
        if not nonblank(document.get(field)):
            raise CardError(f"{field} must be a nonblank string")
    criteria = document.get("acceptance_criteria")
    if not isinstance(criteria, list) or not criteria or not all(map(nonblank, criteria)):
        raise CardError("acceptance_criteria must be a nonempty array of nonblank strings")
    if document.get("status") not in STATUSES:
        raise CardError("status must be one of: " + ", ".join(STATUSES))
    for field in ("project_ids", "depends_on"):
        ids = document.get(field)
        if not isinstance(ids, list) or not all(map(valid_id, ids)):
            raise CardError(f"{field} must be an array of valid IDs")
    parent_id = document.get("parent_id")
    if parent_id is not None and not valid_id(parent_id):
        raise CardError("parent_id must be null or a valid ID")
    if "priority" in document and document["priority"] not in PRIORITIES:
        raise CardError("priority must be one of: " + ", ".join(PRIORITIES))
    return card_id


def read_payload(stream):
    payload = stream.read(MAX_CARD_BYTES + 1)
    if len(payload) > MAX_CARD_BYTES:
        raise CardError(f"task card exceeds {MAX_CARD_BYTES} bytes")
    return payload


def read_existing(directory, card_id):
    path = directory / f"{card_id}.json"
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError as error:
        raise MissingCardError(f"task card {card_id!r} does not exist") from error
    with os.fdopen(fd, "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise CardError(f"{path.name} must be a regular file")
        payload = read_payload(stream)
    validate(payload, card_id)
    return payload


def list_ids(directory):
    try:
        entries = os.scandir(directory)
    except FileNotFoundError:
        return []
    ids = []
    with entries:
        for count, entry in enumerate(entries, 1):
            if count > MAX_DIRECTORY_ENTRIES:
                raise CardError(f"task-card directory exceeds {MAX_DIRECTORY_ENTRIES} entries")
            if entry.name.endswith(".json") and valid_id(entry.name[:-5]):
                if entry.is_file(follow_symlinks=False):
                    ids.append(entry.name[:-5])
    return sorted(ids)


@contextmanager
def write_lock(directory):
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    flags = os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK
    fd = os.open(directory / ".task-cards.lock", flags, 0o600)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise CardError(".task-cards.lock must be a regular file")
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def publish(directory, card_id, payload, expected_etag):
    destination = directory / f"{card_id}.json"
    with write_lock(directory):
        if expected_etag is not None:
            current = read_existing(directory, card_id)
            if etag(current) != expected_etag:
                raise ConflictError(f"task card {card_id!r} changed; read it again before replacing")

        with tempfile.NamedTemporaryFile(dir=directory, prefix=".task-card-", delete=False) as stream:
            temporary = Path(stream.name)
            try:
                stream.write(payload)
                stream.flush()
                os.fsync(stream.fileno())
                if expected_etag is None:
                    try:
                        os.link(temporary, destination)
                    except FileExistsError as error:
                        raise ConflictError(f"task card {card_id!r} already exists") from error
                else:
                    os.replace(temporary, destination)
            finally:
                temporary.unlink(missing_ok=True)

        directory_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)


def emit_card(payload):
    # Embed the original JSON so extensions retain numeric precision and exact content.
    header = f'{{"etag":"{etag(payload)}","card":'.encode("ascii")
    sys.stdout.buffer.writelines((header, payload, b"}\n"))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--directory", type=Path, default=Path("~/Library/Application Support/OC Chan/task-cards"),
        help="task-card directory (default: %(default)s)",
    )
    commands = parser.add_subparsers(dest="command", required=True)
    create = commands.add_parser("create", help="publish a new card")
    create.add_argument("input", help="JSON file or - for stdin")
    get = commands.add_parser("get", help="read a card with its current ETag")
    get.add_argument("id", type=id_argument)
    commands.add_parser("list", help="list IDs by filename")
    replace = commands.add_parser("replace", help="replace a card using its current ETag")
    replace.add_argument("id", type=id_argument)
    replace.add_argument("input", help="complete JSON file or - for stdin")
    replace.add_argument("--if-match", required=True, type=etag_argument, metavar="ETAG")

    args = parser.parse_args()
    try:
        directory = args.directory.expanduser()
        if args.command == "list":
            print(json.dumps(list_ids(directory)))
            return 0
        if args.command == "get":
            payload = read_existing(directory, args.id)
        else:
            if args.input == "-":
                payload = read_payload(sys.stdin.buffer)
            else:
                with open(args.input, "rb") as stream:
                    payload = read_payload(stream)
            card_id = validate(payload, getattr(args, "id", None))
            publish(directory, card_id, payload, getattr(args, "if_match", None))
        emit_card(payload)
        return 0
    except ConflictError as error:
        code = 3
        message = str(error)
    except MissingCardError as error:
        code = 4
        message = str(error)
    except (OSError, ValueError) as error:
        code = 1
        message = str(error)
    print(f"task-cards: {message}", file=sys.stderr)
    return code


if __name__ == "__main__":
    sys.exit(main())
