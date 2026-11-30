import { nodeNoisePrimitives as primitives } from "../src/e2e/node.ts";
import {
  createNoiseHandshake,
  NoiseIdentity,
  sshCodeNoisePrologue,
  type NoisePattern,
} from "../src/e2e/noise.ts";

const initiator = new NoiseIdentity(primitives, primitives.randomBytes(32));
const responder = new NoiseIdentity(primitives, primitives.randomBytes(32));
const psk = primitives.randomBytes(32);
const elapsedMs = (start: bigint) => Number(process.hrtime.bigint() - start) / 1e6;

async function handshake(pattern: NoisePattern) {
  const prologue = sshCodeNoisePrologue(pattern, "benchmark");
  const mode = pattern === "XXpsk3" ? { pattern, psk } : { pattern };
  const i = createNoiseHandshake(primitives, {
    ...mode,
    role: "initiator",
    identity: initiator,
    expectedRemoteStaticKey: responder.publicKey(),
    prologue,
  });
  const r = createNoiseHandshake(primitives, {
    ...mode,
    role: "responder",
    identity: responder,
    expectedRemoteStaticKey: initiator.publicKey(),
    prologue,
  });
  await r.readMessage(await i.writeMessage());
  await i.readMessage(await r.writeMessage());
  await r.readMessage(await i.writeMessage());
  const [a, b] = await Promise.all([i.finish(), r.finish()]);
  if (a.state !== "ready" || b.state !== "ready") throw new Error("Expected pinned handshake");
  return [a.result.transport, b.result.transport] as const;
}

console.log(`Node ${process.version}`);
for (const pattern of ["XX", "XXpsk3"] as const) {
  const samples: number[] = [];
  for (let i = -30; i < 250; i++) {
    const start = process.hrtime.bigint();
    const peers = await handshake(pattern);
    if (i >= 0) samples.push(elapsedMs(start));
    for (const peer of peers) peer.close();
  }
  samples.sort((a, b) => a - b);
  console.log(
    `${pattern} (${samples.length}): median ${samples[125]!.toFixed(3)} ms, p95 ${samples[237]!.toFixed(3)} ms`,
  );
}

for (const size of [128, 16_384]) {
  const [a, b] = await handshake("XX");
  const frame = { kind: 1, flags: 1, streamId: 0, data: new Uint8Array(size) };
  const iterations = 10_000;
  for (let i = 0; i < 500; i++) await b.receiveRecord(await a.sendRecord(frame));
  const start = process.hrtime.bigint();
  for (let i = 0; i < iterations; i++) await b.receiveRecord(await a.sendRecord(frame));
  const seconds = elapsedMs(start) / 1000;
  console.log(
    `${size} B (${iterations}): ${(iterations / seconds).toFixed(0)} records/s (frame + encrypt + decrypt + decode)`,
  );
  a.close();
  b.close();
}
