import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { ConversationHistory, mergeTranscript } from "../memory/conversationHistory";

async function setup(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "myraa-recent-"));
  const history = new ConversationHistory(dir);
  await history.initialize();
  t.after(async () => {
    await history.clear();
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith("myraa-recent-"));
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, history };
}

test("spoken words and growing captions become one question and one answer", async t => {
  const { history } = await setup(t);
  const question = ["What", " is", " the wor", "ld?"].reduce(mergeTranscript, "");
  const answer = ["The", "The world", "The world is Earth."].reduce(mergeTranscript, "");
  history.answer(history.begin(question), answer);
  const now = history.begin("What did I just ask?");
  const rows = history.recall("", now);
  assert.deepEqual(rows.map(({ user, myraa, turnsAgo }) => [user, myraa, turnsAgo]),
    [["What is the world?", "The world is Earth.", 1]]);
  assert.doesNotMatch(history.context(now), /just ask/);
});

test("interrupted questions survive and replies cannot cross between sessions", async t => {
  const { history } = await setup(t);
  const a = history.begin("What is a galaxy?");
  const b = history.begin("What is Earth?");
  history.answer(b, "A planet.");
  history.answer(undefined, "Private task notification");
  assert.equal(history.recall()[0].myraa, undefined);
  assert.equal(history.recall()[1].myraa, "A planet.");
  assert.doesNotMatch(history.context(), /Private task/);
  await history.clear();
  history.answer(a, "Late response");
  assert.equal(history.context(), "");
});

test("history persists across restarts and clears independently of older writes", async t => {
  const { history, dir } = await setup(t);
  await history.answer(history.begin("What is the world?"), "Earth.");
  const fresh = new ConversationHistory(dir);
  await fresh.initialize();
  assert.equal(fresh.recall()[0]?.myraa, "Earth.");
  fresh.begin("I asked a second question");
  await fresh.clear();
  await history.initialize();
  assert.deepEqual(history.recall(), []);
});

test("older topics can be retrieved with recency labels while prompt size stays bounded", async t => {
  const { history } = await setup(t);
  history.begin("Expired question");
  history.answer(history.begin("Tell me about Saturn"), "It has rings.");
  for (let i = 0; i < 39; i++) history.answer(history.begin("Example " + i), "a".repeat(3000));
  const rows = history.recall("Saturn");
  assert.equal(rows[0].turnsAgo, 40);
  assert.equal(rows[0].myraa, "It has rings.");
  assert.equal(rows.at(-1)?.user, "Example 38");
  assert.equal(history.recall("Expired").some(r => r.user === "Expired question"), false);
  assert.ok(history.context().length < 6000);
  assert.doesNotMatch(history.context(), /Saturn/);
});

test("credentials, private turns and their echoes are left out of recent history", async t => {
  const { history } = await setup(t);
  for (const message of ["my password is example", "my OTP is 123456", "don't save this please", "sk-" + "x".repeat(45)]) {
    history.answer(history.begin(message), "I heard " + message);
  }
  assert.deepEqual(history.recall(), []);
  history.answer(history.begin("Are you there?"), "api key: private");
  assert.equal(history.recall()[0].myraa, undefined);
});
