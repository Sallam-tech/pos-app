/* eslint-disable @typescript-eslint/no-explicit-any -- the fake cloud stores the JSON it is given */
import { CloudError, sha256Hex, type CloudClient } from "../../src/server/cloud/client";

// A fake cloud that applies the same rules as the reviewed SQL functions: contiguous numbers, hash proof,
// idempotent replays, and a new generation that stays hidden until its final batch.
export function fakeCloud() {
  const gens = new Map<number, { seq: number; hashes: Map<number, string>; entities: Map<string, any> }>();
  let counter = 0, device = 0, visible: number | null = null, dropAck = false, published = 0;
  const start = () => { counter++; gens.set(counter, { seq: 0, hashes: new Map(), entities: new Map() }); return counter; };
  device = start();
  const client = {
    async status() { return { generation: device, publishedSeq: gens.get(device)!.seq, complete: false }; },
    async publish(generation: number, seq: number, hash: string, final: boolean, payload: string) {
      if (generation !== device) throw new CloudError("CONFLICT", 409);
      if (sha256Hex(payload) !== hash) throw new CloudError("BAD", 400);
      const g = gens.get(generation)!;
      if (seq <= g.seq) {
        if (g.hashes.get(seq) === hash) return { ok: true, replay: true, publishedSeq: g.seq, complete: true };
        throw new CloudError("CONFLICT", 409);
      }
      if (seq !== g.seq + 1) throw new CloudError("CONFLICT", 409);
      const doc = JSON.parse(payload);
      if (doc.entities.length > 500 || Buffer.byteLength(payload) > 1048576) throw new CloudError("BAD", 400);
      for (const e of doc.entities) g.entities.set(e.type + "/" + e.id, e);
      g.hashes.set(seq, hash); g.seq = seq; published++;
      if (final) visible = generation;
      if (dropAck) { dropAck = false; throw new CloudError("NETWORK"); }
      return { ok: true, replay: false, publishedSeq: seq, complete: final };
    },
    async restartGeneration() { device = start(); return device; },
    async purge() { for (const id of [...gens.keys()]) if (id !== visible && id !== device) gens.delete(id); return 0; },
  };
  return {
    client: client as unknown as CloudClient,
    seen: () => (visible === null ? undefined : gens.get(visible)!.entities),
    byType: (type: string) => [...(visible === null ? [] : gens.get(visible)!.entities.values())].filter(e => e.type === type),
    dropNextAck() { dropAck = true; },
    visibleGeneration: () => visible, deviceGeneration: () => device, batches: () => published,
  };
}
