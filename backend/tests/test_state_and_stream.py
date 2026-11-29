"""State store deltas and the SSE hub's snapshot-first behaviour."""

import json

from f1live.decode import encode_z
from f1live.merge import merge
from f1live.messages import Message
from f1live.server import Hub
from f1live.state import StateStore


class _Mgr:
    source = None

    def status(self):
        return {"source": {"kind": "test", "state": "idle"}}


def _events(q):
    out = []
    while not q.empty():
        item = q.get_nowait()
        head, data = item.split("\n", 1)
        out.append((head.removeprefix("event: "), json.loads(data.removeprefix("data: ").strip())))
    return out


def _snap(store, topic, data):
    store.apply_message(Message(0, topic, data, snapshot=True))


def test_client_state_from_snapshot_plus_patches_equals_server_state():
    store = StateStore()
    _snap(store, "TimingData", {"Lines": {"1": {"Sectors": [{"Value": ""}, {"Value": ""}]}}})
    client = store.snapshot()
    store.drain_delta()
    store.apply_message(Message(1, "TimingData", {"Lines": {"1": {"Sectors": {"0": {"Value": "30.1"}}}}}))
    store.apply_message(Message(2, "TimingData", {"Lines": {"1": {"Sectors": {"1": {"Value": "31.2"}}}}}))
    store.apply_message(Message(3, "RaceControlMessages", {"Messages": {"0": {"Message": "hi"}}}))
    delta = store.drain_delta()
    merge(client, delta)
    server = store.snapshot()
    for topic in ("TimingData", "RaceControlMessages"):
        assert client[topic] == server[topic]


def test_telemetry_is_decoded_and_raw_z_never_public():
    store = StateStore()
    payload = encode_z({"Entries": [{"Utc": "2026-01-01T00:00:00Z", "Cars": {"4": {"Channels": {
        "0": 10500, "2": 312, "3": 8, "4": 99, "5": 0, "45": 12}}}}]})
    store.apply_message(Message(1, "CarData.z", payload, ts="2026-01-01T00:00:00Z"))
    snap = store.snapshot()
    assert "CarData.z" not in snap
    assert snap["CarData"]["Cars"]["4"] == {"rpm": 10500, "speed": 312, "gear": 8, "throttle": 99,
                                            "brake": 0, "drs": 12}
    assert snap["Feed"]["telemetry"] is True
    assert store.drain_delta()["CarData"]["Cars"]["4"]["speed"] == 312


def _pos_item(ts, **cars):
    return {"Timestamp": ts, "Entries": {n: {"X": x, "Y": y, "Z": 0, "Status": "OnTrack"} for n, (x, y) in cars.items()}}


def _pos_msg(*items):
    return Message(1, "Position.z", encode_z({"Position": list(items)}))


def test_position_patch_carries_every_timed_sample_of_the_message():
    store = StateStore()
    store.drain_delta()
    store.apply_message(_pos_msg(
        _pos_item("2026-01-01T00:00:00.000Z", **{"1": (10, 20), "2": (0, 0)}),  # car 2 is in the garage
        _pos_item("2026-01-01T00:00:00.250Z", **{"1": (15, 20)}),
        _pos_item("2026-01-01T00:00:00.500Z", **{"1": (20, 21)}),
    ))
    pos = store.drain_delta()["Position"]
    # The public value is still just the newest sample...
    assert pos["Timestamp"] == "2026-01-01T00:00:00.500Z"
    assert pos["Entries"]["1"]["X"] == 20
    # ...and every timed item rides along, oldest first, garage dropped, as compact [x, y].
    assert [s["Timestamp"] for s in pos["Samples"]] == [
        "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.250Z", "2026-01-01T00:00:00.500Z"]
    assert pos["Samples"][0]["Entries"] == {"1": [10, 20]}
    assert pos["Samples"][2]["Entries"] == {"1": [20, 21]}
    # Sent once, and never part of a snapshot.
    assert store.drain_delta() is None
    assert "Samples" not in store.snapshot()["Position"]


def test_position_samples_from_messages_in_one_flush_accumulate_in_order():
    store = StateStore()
    store.drain_delta()
    store.apply_message(_pos_msg(_pos_item("2026-01-01T00:00:00.000Z", **{"1": (1, 1)}),
                                 _pos_item("2026-01-01T00:00:00.250Z", **{"1": (2, 1)})))
    store.apply_message(_pos_msg(_pos_item("2026-01-01T00:00:01.000Z", **{"1": (5, 1)})))
    samples = store.drain_delta()["Position"]["Samples"]
    assert [s["Timestamp"][-7:] for s in samples] == ["00.000Z", "00.250Z", "01.000Z"]


def test_position_samples_are_capped_and_dropped_on_reset():
    from f1live.state import MAX_PENDING_SAMPLES
    store = StateStore()
    for i in range(MAX_PENDING_SAMPLES + 10):
        store.apply_message(_pos_msg(_pos_item(f"2026-01-01T00:{i // 60:02d}:{i % 60:02d}.000Z", **{"1": (i + 1, 1)})))
    assert len(store.drain_delta()["Position"]["Samples"]) == MAX_PENDING_SAMPLES
    store.apply_message(_pos_msg(_pos_item("2026-01-01T01:00:00.000Z", **{"1": (7, 7)})))
    store.reset()
    store.apply_message(Message(1, "LapCount", {"CurrentLap": 1}))
    assert "Position" not in store.drain_delta()


def test_bad_message_counts_error_and_keeps_going():
    store = StateStore()
    store.apply_message(Message(1, "Position.z", "%%%"))
    store.apply_message(Message(2, "LapCount", {"CurrentLap": 3}))
    snap = store.snapshot()
    assert snap["Feed"]["errors"] == 1
    assert snap["LapCount"] == {"CurrentLap": 3}


def test_new_client_gets_snapshot_first_then_patches():
    store = StateStore()
    hub = Hub(store, _Mgr())
    _snap(store, "LapCount", {"CurrentLap": 1, "TotalLaps": 50})
    q = hub.register()
    kinds = [k for k, _ in _events(q)]
    assert kinds == ["status", "snapshot"]
    store.apply_message(Message(5, "LapCount", {"CurrentLap": 2}))
    hub.flush()
    (kind, body), = _events(q)
    assert kind == "patch" and body["changes"]["LapCount"] == {"CurrentLap": 2}


def test_reset_pushes_fresh_snapshot_to_connected_clients():
    """Reconnect-from-snapshot, server side: a feed reconnect resets the
    store, and every connected browser is sent a full replacement snapshot
    instead of patches against state that no longer exists."""
    store = StateStore()
    hub = Hub(store, _Mgr())
    _snap(store, "LapCount", {"CurrentLap": 9, "TotalLaps": 50})
    q = hub.register()
    _events(q)
    store.reset()
    _snap(store, "LapCount", {"CurrentLap": 10, "TotalLaps": 50})
    store.apply_message(Message(1, "TrackStatus", {"Status": "4"}))
    hub.flush()
    events = _events(q)
    assert [k for k, _ in events] == ["snapshot"]
    state = events[0][1]["state"]
    assert state["LapCount"]["CurrentLap"] == 10 and state["TrackStatus"]["Status"] == "4"


def test_second_client_does_not_steal_first_clients_patch():
    store = StateStore()
    hub = Hub(store, _Mgr())
    _snap(store, "LapCount", {"CurrentLap": 1})
    q1 = hub.register()
    _events(q1)
    store.apply_message(Message(1, "LapCount", {"CurrentLap": 2}))
    q2 = hub.register()  # registering flushes the pending patch to q1 first
    assert [b["changes"]["LapCount"] for k, b in _events(q1) if k == "patch"] == [{"CurrentLap": 2}]
    snap2 = [b for k, b in _events(q2) if k == "snapshot"][0]
    assert snap2["state"]["LapCount"]["CurrentLap"] == 2


def test_close_clients_ends_every_stream_promptly():
    """Shutdown must not wait on SSE streams: each queue gets an end marker
    immediately, even if it had a backlog."""
    store = StateStore()
    hub = Hub(store, _Mgr())
    queues = [hub.register() for _ in range(3)]
    hub.close_clients()
    for q in queues:
        assert q.qsize() == 1 and q.get_nowait() is None
