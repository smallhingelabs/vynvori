// S1 probe 4: events held by the local event bus do not survive a process restart. Run twice against one database:
// `emit` queues a grouped event and exits, `release` runs in a fresh process and releases the same group.
const assert = require("node:assert/strict");
const { Modules } = require("@medusajs/framework/utils");
const { settle, fact } = require("./util.cjs");
exports.default = async function ({ container, args }) {
  const bus = container.resolve(Modules.EVENT_BUS);
  const received = [];
  bus.subscribe("m4.probe.grouped", async e => { received.push(e.data); });
  if (args[0] === "emit") {
    await bus.emit({ name: "m4.probe.grouped", data: { id: "g-1" }, metadata: { eventGroupId: "m4-probe-group" } });
    await bus.releaseGroupedEvents("m4-probe-group"); await settle();
    assert.equal(received.length, 1);
    fact("restart.same_process_release_delivers", { received: received.length });
    await bus.emit({ name: "m4.probe.grouped", data: { id: "g-2" }, metadata: { eventGroupId: "m4-probe-lost-group" } });
    fact("restart.queued_group_left_unreleased", true);
  } else {
    await bus.releaseGroupedEvents("m4-probe-lost-group"); await settle();
    assert.equal(received.length, 0);
    fact("restart.new_process_cannot_release_old_group", { received: received.length });
  }
};
