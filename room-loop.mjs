import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createChat } from './chat.mjs';
import { Ledger } from './ledger.mjs';
import { createSlackRoom } from './slack-fixture.mjs';
import { createInterface } from 'node:readline';
import { capabilities, parseDelivery, encodeEvent } from './protocol.mjs';
const lines = createInterface({input:process.stdin})[Symbol.asyncIterator]();
const read = async () => JSON.parse((await lines.next()).value);
const emit = value => console.log(JSON.stringify(value));
const room = createSlackRoom();
const ledger = new Ledger(join(process.argv[2], 'synthetic.sqlite'));
const transport = {
  handler: f=>f,
  async postEvent(e) {
    emit(JSON.parse(Buffer.from(encodeEvent(e)).toString('utf8')));
    return await read();
  }
};
const chat = createChat({adapter:room.createAdapter(),ledger,transport});
emit(capabilities());
assert.equal((await chat.ingest(room.question())).status,'accepted');
let progress;
for (const kind of ['message', 'final']) {
  const delivery = parseDelivery(Buffer.from(JSON.stringify(await read())));
  assert.equal(delivery.kind, kind);
  const receipt = await chat.deliver(delivery);
  assert.equal(receipt.status, 'delivered');
  assert.deepEqual(await chat.deliver(delivery), receipt);
  if (kind === 'message') {
    progress = { delivery, receipt };
  } else {
    assert.deepEqual(await chat.deliver(progress.delivery), progress.receipt);
    assert.equal(room.posts.length, 2);
  }
  emit(receipt);
}
ledger.close();
