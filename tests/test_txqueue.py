"""TxQueue asks the etiquette before every send."""

import asyncio

from openhop_openbot.mesh.etiquette import SEND, Verdict
from openhop_openbot.mesh.txqueue import TxJob, TxQueue


class Policy:
    def __init__(self, *verdicts):
        self.verdicts = list(verdicts)
        self.calls = 0

    def clear(self, job, now, wall):
        self.calls += 1
        v = self.verdicts.pop(0) if self.verdicts else SEND
        if isinstance(v, Exception):
            raise v
        return v


async def run_queue(q, until, timeout=3.0):
    task = asyncio.ensure_future(q.run())
    try:
        for _ in range(int(timeout / 0.02)):
            if until():
                break
            await asyncio.sleep(0.02)
    finally:
        q.stop()
        await task


def make(policy):
    sent, results = [], []

    async def send(job):
        sent.append(job.text)
        return True

    q = TxQueue(send, gap_s=0, max_per_min=100, etiquette=policy,
                on_result=lambda job, ok, why: results.append((job.text, ok, why)))
    return q, sent, results


async def test_a_dropped_job_is_reported_with_its_reason():
    q, sent, results = make(Policy(Verdict("drop", reason="answered by X")))
    q.put(TxJob(text="hi", channel_idx=1))
    await run_queue(q, lambda: results)
    assert sent == [] and results == [("hi", False, "answered by X")]
    assert q.dropped == 1 and len(q) == 0


async def test_a_wait_delays_the_job_then_sends_it():
    policy = Policy(Verdict("wait", wait_s=0.2))
    q, sent, results = make(policy)
    q.put(TxJob(text="hi", channel_idx=1))
    await run_queue(q, lambda: sent)
    assert sent == ["hi"] and policy.calls == 2
    assert results == [("hi", True, "")]


async def test_an_etiquette_error_sends_anyway():
    q, sent, _ = make(Policy(RuntimeError("boom")))
    q.put(TxJob(text="hi", channel_idx=1))
    await run_queue(q, lambda: sent)
    assert sent == ["hi"]


async def test_no_etiquette_sends_as_before():
    q, sent, _ = make(None)
    q.put(TxJob(text="hi", channel_idx=1))
    await run_queue(q, lambda: sent)
    assert sent == ["hi"]


def test_job_defaults():
    job = TxJob(text="hi")
    assert job.yield_to is None and job.usage is None and job.quiet_since is None
    assert job.asked_at == job.queued_at


def test_cancel_removes_and_reports_matching_jobs():
    results = []
    q = TxQueue(
        lambda job: None, on_result=lambda job, ok, why: results.append((job.text, ok, why))
    )
    for t, g in (("a", 1), ("b", 1), ("c", 2)):
        q.put(TxJob(text=t, group=g))
    assert q.cancel(lambda j: j.group == 1) == 2
    assert [j.text for j in q._jobs] == ["c"]
    assert results == [("a", False, "cancelled"), ("b", False, "cancelled")]
    assert q.find(lambda j: j.group == 2)[0].text == "c"


def test_staleness_counts_from_not_before():
    import time
    results = []
    q = TxQueue(lambda job: None, on_result=lambda job, ok, why: results.append(why))
    now = time.monotonic()
    late = TxJob(text="late", queued_at=now - 70, not_before=now - 5)
    old = TxJob(text="old", queued_at=now - 70, not_before=now - 65)
    q.put(late)
    q.put(old)
    assert q._next_ready(now) is late
    assert results == ["stale"]


def test_group_defaults():
    job = TxJob(text="hi")
    assert job.group is None and job.part is None and job.group_rest == ()
