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
for (let i=0;i<2;i++) {
 const d = parseDelivery(Buffer.from(JSON.stringify(await read())));
 const r = await chat.deliver(d);
 assert.equal(r.status,'delivered');
 assert.deepEqual(await chat.deliver(d),r);
 emit(r);
}
assert.equal(room.posts.length,2);
ledger.close();
