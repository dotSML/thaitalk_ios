import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  SONIOX_VOICE_API_BASE_URL,
  SONIOX_VOICE_EU_API_BASE_URL,
  SonioxEphemeralVoiceManager,
  createSonioxClonedVoice,
  deleteSonioxClonedVoice,
  getSonioxVoiceStatus,
  normalizeEnrollmentAudioToWav,
  pcm16BufferToWavBuffer,
  prepareSonioxCloneUploadWav,
  resolveDefaultSonioxRegion,
  resolveSonioxVoiceApiBaseUrl,
  waitForSonioxVoiceReady,
} from './sonioxVoiceCloneClient.ts';

async function withMockServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse
  ) => void | Promise<void>,
  run: (baseUrl: string) => Promise<void>
): Promise<void> {
  const server = http.createServer((req, res) => {
    void Promise.resolve(handler(req, res));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  }
}

async function readRequestBuffer(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(
      Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    );
  }
  return Buffer.concat(chunks);
}

interface ParsedMultipartPart {
  name: string;
  filename?: string;
  contentType?: string;
  body: Buffer;
}

function parseMultipartFormData(
  contentTypeHeader: string | undefined,
  rawBody: Buffer
): ParsedMultipartPart[] {
  assert.ok(contentTypeHeader, 'Expected Content-Type header');
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(
    contentTypeHeader
  );
  assert.ok(boundaryMatch, `Missing multipart boundary in ${contentTypeHeader}`);
  const boundary = boundaryMatch[1] ?? boundaryMatch[2]!;
  const delimiter = Buffer.from(`--${boundary}`, 'latin1');
  const headerSep = Buffer.from('\r\n\r\n', 'latin1');

  const parts: ParsedMultipartPart[] = [];
  let searchFrom = rawBody.indexOf(delimiter);
  while (searchFrom !== -1) {
    const partStart = searchFrom + delimiter.length;
    if (
      rawBody[partStart] === 0x2d &&
      rawBody[partStart + 1] === 0x2d
    ) {
      // Closing `--boundary--`
      break;
    }
    const contentStart =
      rawBody[partStart] === 0x0d && rawBody[partStart + 1] === 0x0a
        ? partStart + 2
        : partStart;
    const nextDelimiter = rawBody.indexOf(delimiter, contentStart);
    if (nextDelimiter === -1) break;

    const headerEnd = rawBody.indexOf(headerSep, contentStart);
    assert.ok(
      headerEnd !== -1 && headerEnd < nextDelimiter,
      'Malformed multipart headers'
    );
    const headerBlock = rawBody
      .subarray(contentStart, headerEnd)
      .toString('utf8');
    let bodyEnd = nextDelimiter;
    if (
      bodyEnd >= 2 &&
      rawBody[bodyEnd - 2] === 0x0d &&
      rawBody[bodyEnd - 1] === 0x0a
    ) {
      bodyEnd -= 2;
    }
    const body = rawBody.subarray(headerEnd + 4, bodyEnd);

    const dispLine = headerBlock
      .split('\r\n')
      .find((line) => /^content-disposition:/i.test(line));
    const typeLine = headerBlock
      .split('\r\n')
      .find((line) => /^content-type:/i.test(line));
    const nameMatch = /\bname="([^"]+)"/.exec(dispLine ?? '');
    const fileMatch = /\bfilename="([^"]+)"/.exec(dispLine ?? '');
    assert.ok(nameMatch?.[1], `Missing part name in ${headerBlock}`);

    parts.push({
      name: nameMatch[1],
      filename: fileMatch?.[1],
      contentType: typeLine?.split(':').slice(1).join(':').trim(),
      body,
    });
    searchFrom = nextDelimiter;
  }
  return parts;
}

test('resolveSonioxVoiceApiBaseUrl maps EU and Global regions to their region-scoped Soniox REST endpoints', () => {
  assert.equal(SONIOX_VOICE_EU_API_BASE_URL, 'https://api.eu.soniox.com');
  assert.equal(SONIOX_VOICE_API_BASE_URL, 'https://api.soniox.com');
  assert.equal(
    resolveSonioxVoiceApiBaseUrl('eu'),
    'https://api.eu.soniox.com'
  );
  assert.equal(
    resolveSonioxVoiceApiBaseUrl('global'),
    'https://api.soniox.com'
  );
});

test('resolveDefaultSonioxRegion defaults to EU unless SONIOX_REGION is global', () => {
  assert.equal(resolveDefaultSonioxRegion(undefined), 'eu');
  assert.equal(resolveDefaultSonioxRegion(''), 'eu');
  assert.equal(resolveDefaultSonioxRegion('eu'), 'eu');
  assert.equal(resolveDefaultSonioxRegion('EU'), 'eu');
  assert.equal(resolveDefaultSonioxRegion('global'), 'global');
  assert.equal(resolveDefaultSonioxRegion(' GLOBAL '), 'global');
});

test('resolveDefaultSonioxRegion reads process.env.SONIOX_REGION by default', () => {
  const previous = process.env.SONIOX_REGION;
  try {
    delete process.env.SONIOX_REGION;
    assert.equal(resolveDefaultSonioxRegion(), 'eu');
    process.env.SONIOX_REGION = 'global';
    assert.equal(resolveDefaultSonioxRegion(), 'global');
    process.env.SONIOX_REGION = 'eu';
    assert.equal(resolveDefaultSonioxRegion(), 'eu');
  } finally {
    if (previous === undefined) delete process.env.SONIOX_REGION;
    else process.env.SONIOX_REGION = previous;
  }
});

test('pcm16BufferToWavBuffer builds a valid 44-byte mono PCM16 RIFF/WAVE header with even-byte alignment', () => {
  const rawPcm = Buffer.from([0x11, 0x22, 0x33, 0x44, 0x55, 0x66]);
  const wav = pcm16BufferToWavBuffer(rawPcm, 16000);

  assert.equal(wav.length, 44 + 6);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt32LE(4), 36 + 6);
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.toString('ascii', 12, 16), 'fmt ');
  assert.equal(wav.readUInt32LE(16), 16); // PCM chunk size
  assert.equal(wav.readUInt16LE(20), 1); // PCM format
  assert.equal(wav.readUInt16LE(22), 1); // Mono
  assert.equal(wav.readUInt32LE(24), 16000); // Sample rate
  assert.equal(wav.readUInt32LE(28), 32000); // Byte rate
  assert.equal(wav.readUInt16LE(32), 2); // Block align
  assert.equal(wav.readUInt16LE(34), 16); // Bits per sample
  assert.equal(wav.toString('ascii', 36, 40), 'data');
  assert.equal(wav.readUInt32LE(40), 6);
  assert.equal(wav.subarray(44).equals(rawPcm), true);

  // Odd-length Uint8Array slice with non-zero byteOffset trims trailing odd byte
  const backing = new Uint8Array([0xaa, 0xbb, 0x01, 0x02, 0x03, 0x04, 0x99]);
  const oddView = backing.subarray(2, 7); // 5 bytes -> aligned to 4 bytes
  const wav8k = pcm16BufferToWavBuffer(oddView, 8000);
  assert.equal(wav8k.length, 44 + 4);
  assert.equal(wav8k.readUInt32LE(4), 40);
  assert.equal(wav8k.readUInt32LE(24), 8000);
  assert.equal(wav8k.readUInt32LE(28), 16000);
  assert.equal(wav8k.readUInt32LE(40), 4);
  assert.deepEqual(
    Array.from(wav8k.subarray(44)),
    [0x01, 0x02, 0x03, 0x04]
  );

  // Empty/1-byte input and invalid sampleRate fall back safely
  const emptyWav = pcm16BufferToWavBuffer(Buffer.from([0x7f]), -100);
  assert.equal(emptyWav.length, 44);
  assert.equal(emptyWav.readUInt32LE(4), 36);
  assert.equal(emptyWav.readUInt32LE(24), 16000);
  assert.equal(emptyWav.readUInt32LE(40), 0);
});

test('createSonioxClonedVoice sends Bearer auth, sanitized multipart name, and WAV blob, and validates errors', async () => {
  const pcm = Buffer.alloc(640, 0x2a);
  const wav = pcm16BufferToWavBuffer(pcm, 16000);

  let seenMethod = '';
  let seenPath = '';
  let seenAuth = '';
  let seenParts: ParsedMultipartPart[] = [];

  await withMockServer(
    async (req, res) => {
      seenMethod = req.method ?? '';
      seenPath = req.url ?? '';
      seenAuth = String(req.headers.authorization ?? '');
      const rawBody = await readRequestBuffer(req);
      seenParts = parseMultipartFormData(req.headers['content-type'], rawBody);

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'voice_abc123',
          name: seenParts.find((p) => p.name === 'name')?.body.toString('utf8'),
          models: [
            {
              model: 'tts-rt-v2',
              status: 'processing',
              error_type: null,
              error_message: null,
            },
          ],
        })
      );
    },
    async (baseUrl) => {
      const longDirtyName = `  ../spk\u0007/"${'x'.repeat(160)}  `;
      const created = await createSonioxClonedVoice({
        apiKey: 'sx_test_key_01',
        name: longDirtyName,
        wavBuffer: wav,
        baseUrl: `${baseUrl}/`,
      });

      assert.equal(seenMethod, 'POST');
      assert.equal(seenPath, '/v1/voices');
      assert.equal(seenPath.includes('api_key'), false);
      assert.equal(seenAuth, 'Bearer sx_test_key_01');

      const namePart = seenParts.find((p) => p.name === 'name');
      const filePart = seenParts.find((p) => p.name === 'file');
      assert.ok(namePart, 'Expected multipart name field');
      assert.ok(filePart, 'Expected multipart file field');
      assert.equal(
        seenParts.some((p) => p.name === 'api_key'),
        false,
        'REST multipart body must not carry api_key'
      );

      const sentName = namePart.body.toString('utf8');
      assert.ok(sentName.length >= 1 && sentName.length <= 128);
      assert.equal(sentName.includes('/'), false);
      assert.equal(sentName.includes('"'), false);
      assert.equal(sentName.includes('\u0007'), false);
      assert.equal(filePart.filename, `${sentName}.wav`);
      assert.equal(filePart.contentType, 'audio/wav');
      assert.equal(filePart.body.equals(wav), true);

      assert.equal(created.id, 'voice_abc123');
      assert.equal(created.name, sentName);
      assert.deepEqual(created.models, [
        {
          model: 'tts-rt-v2',
          status: 'processing',
          error_type: null,
          error_message: null,
        },
      ]);
    }
  );

  // Error responses: HTTP 400 and 200 missing id
  let reqIdx = 0;
  await withMockServer(
    (_req, res) => {
      reqIdx += 1;
      if (reqIdx === 1) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error_message: 'Audio sample too short' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ name: 'missing-id' }));
    },
    async (baseUrl) => {
      await assert.rejects(
        () =>
          createSonioxClonedVoice({
            apiKey: 'sx_test_key',
            name: 'test-voice',
            wavBuffer: wav,
            baseUrl,
          }),
        /HTTP 400.*Audio sample too short/
      );
      await assert.rejects(
        () =>
          createSonioxClonedVoice({
            apiKey: 'sx_test_key',
            name: 'test-voice',
            wavBuffer: wav,
            baseUrl,
          }),
        /missing a valid voice id/i
      );
    }
  );

  await assert.rejects(
    () =>
      createSonioxClonedVoice({
        apiKey: 'unused',
        name: 'test-voice',
        wavBuffer: wav,
      }),
    /API key is required/i
  );
  await assert.rejects(
    () =>
      createSonioxClonedVoice({
        apiKey: 'sx_key',
        name: 'test-voice',
        wavBuffer: Buffer.alloc(0),
      }),
    /non-empty WAV buffer/i
  );
});

test('getSonioxVoiceStatus and waitForSonioxVoiceReady handle polling transitions, failures, timeouts, aborts, and network errors without throwing', async () => {
  // 1. Poll processing -> processing -> ready (ignoring other already-ready models)
  let pollCount = 0;
  let seenAuth = '';
  let seenPath = '';

  await withMockServer(
    (req, res) => {
      pollCount += 1;
      seenAuth = String(req.headers.authorization ?? '');
      seenPath = req.url ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      const targetStatus = pollCount < 3 ? 'processing' : 'ready';
      res.end(
        JSON.stringify({
          id: 'voice/special id',
          name: 'spk-1',
          models: [
            { model: 'other-model', status: 'ready' },
            { model: 'tts-rt-v2', status: targetStatus },
          ],
        })
      );
    },
    async (baseUrl) => {
      const singleStatus = await getSonioxVoiceStatus({
        apiKey: 'sx_poll_key',
        voiceId: 'voice/special id',
        baseUrl,
      });
      assert.equal(seenAuth, 'Bearer sx_poll_key');
      assert.equal(seenPath, '/v1/voices/voice%2Fspecial%20id');
      assert.equal(singleStatus.id, 'voice/special id');
      assert.equal(singleStatus.models?.[1]?.status, 'processing');

      const ready = await waitForSonioxVoiceReady({
        apiKey: 'sx_poll_key',
        voiceId: 'voice/special id',
        targetModel: 'tts-rt-v2',
        baseUrl,
        timeoutMs: 2_000,
        pollIntervalMs: 15,
      });
      assert.equal(ready, true);
      assert.equal(pollCount, 3);
    }
  );

  // 2. Single-model entry fallback resolves true even if model name differs
  await withMockServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'voice_single',
          name: 'single',
          models: [{ model: 'tts-v2-default', status: 'ready' }],
        })
      );
    },
    async (baseUrl) => {
      const ready = await waitForSonioxVoiceReady({
        apiKey: 'sx_key',
        voiceId: 'voice_single',
        targetModel: 'tts-rt-v2',
        baseUrl,
        timeoutMs: 1_000,
        pollIntervalMs: 10,
      });
      assert.equal(ready, true);
    }
  );

  // 3. Immediate false on 'failed' or 'error' (no extra polls!)
  for (const terminalStatus of ['failed', 'error']) {
    let calls = 0;
    await withMockServer(
      (_req, res) => {
        calls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'voice_bad',
            name: 'bad',
            models: [
              {
                model: 'tts-rt-v2',
                status: terminalStatus,
                error_type: 'invalid_audio',
                error_message: 'Clip too noisy',
              },
            ],
          })
        );
      },
      async (baseUrl) => {
        const ready = await waitForSonioxVoiceReady({
          apiKey: 'sx_key',
          voiceId: 'voice_bad',
          baseUrl,
          timeoutMs: 2_000,
          pollIntervalMs: 15,
        });
        assert.equal(ready, false);
        assert.equal(calls, 1);
      }
    );
  }

  // 4. Timeout resolves false cleanly
  await withMockServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'voice_slow',
          name: 'slow',
          models: [{ model: 'tts-rt-v2', status: 'processing' }],
        })
      );
    },
    async (baseUrl) => {
      const ready = await waitForSonioxVoiceReady({
        apiKey: 'sx_key',
        voiceId: 'voice_slow',
        baseUrl,
        timeoutMs: 55,
        pollIntervalMs: 20,
      });
      assert.equal(ready, false);
    }
  );

  // 5. AbortSignal resolves false immediately during poll sleep
  await withMockServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'voice_abort',
          name: 'abort',
          models: [{ model: 'tts-rt-v2', status: 'processing' }],
        })
      );
    },
    async (baseUrl) => {
      const ac = new AbortController();
      const started = Date.now();
      setTimeout(() => ac.abort(new Error('cancelled')), 25);
      const ready = await waitForSonioxVoiceReady({
        apiKey: 'sx_key',
        voiceId: 'voice_abort',
        baseUrl,
        timeoutMs: 5_000,
        pollIntervalMs: 2_000,
        signal: ac.signal,
      });
      assert.equal(ready, false);
      assert.ok(Date.now() - started < 500, 'Expected immediate return on abort');
    }
  );

  // 6. Network / HTTP error resolves false without throwing
  const networkFailed = await waitForSonioxVoiceReady({
    apiKey: 'sx_key',
    voiceId: 'voice_net',
    baseUrl: 'http://127.0.0.1:1',
    timeoutMs: 1_000,
    pollIntervalMs: 20,
  });
  assert.equal(networkFailed, false);
});

test('deleteSonioxClonedVoice returns true on 2xx/404 and false quietly on server/network failures', async () => {
  const statuses = [204, 200, 404, 500];
  let idx = 0;
  const seenDeletes: Array<{ method: string; url: string; auth: string }> = [];

  await withMockServer(
    (req, res) => {
      seenDeletes.push({
        method: req.method ?? '',
        url: req.url ?? '',
        auth: String(req.headers.authorization ?? ''),
      });
      const code = statuses[idx++] ?? 500;
      res.writeHead(code);
      res.end();
    },
    async (baseUrl) => {
      assert.equal(
        await deleteSonioxClonedVoice({
          apiKey: 'sx_del_key',
          voiceId: 'voice_1',
          baseUrl,
        }),
        true
      );
      assert.equal(
        await deleteSonioxClonedVoice({
          apiKey: 'sx_del_key',
          voiceId: 'voice_2',
          baseUrl,
        }),
        true
      );
      assert.equal(
        await deleteSonioxClonedVoice({
          apiKey: 'sx_del_key',
          voiceId: 'voice_missing',
          baseUrl,
        }),
        true
      );
      assert.equal(
        await deleteSonioxClonedVoice({
          apiKey: 'sx_del_key',
          voiceId: 'voice_err',
          baseUrl,
        }),
        false
      );
    }
  );

  assert.equal(seenDeletes.length, 4);
  assert.equal(seenDeletes[0]?.method, 'DELETE');
  assert.equal(seenDeletes[0]?.url, '/v1/voices/voice_1');
  assert.equal(seenDeletes[0]?.auth, 'Bearer sx_del_key');

  assert.equal(
    await deleteSonioxClonedVoice({
      apiKey: 'sx_del_key',
      voiceId: 'voice_offline',
      baseUrl: 'http://127.0.0.1:1',
      timeoutMs: 500,
    }),
    false
  );
});

test('SonioxEphemeralVoiceManager handles polling readiness, deduplication, maxClones cap, failed auto-delete, and idempotent cleanupAll', async () => {
  let nextId = 0;
  const voicePollCounts = new Map<string, number>();
  const voiceModeById = new Map<string, 'ready-after-2' | 'fail'>();
  const createdIds: string[] = [];
  const deletedIds: string[] = [];

  await withMockServer(
    async (req, res) => {
      const url = req.url ?? '';
      if (req.method === 'POST' && url === '/v1/voices') {
        const raw = await readRequestBuffer(req);
        const parts = parseMultipartFormData(req.headers['content-type'], raw);
        const name =
          parts.find((p) => p.name === 'name')?.body.toString('utf8') ?? '';
        nextId += 1;
        const id = `v_${nextId}`;
        createdIds.push(id);
        voicePollCounts.set(id, 0);
        voiceModeById.set(
          id,
          name.includes('fail') ? 'fail' : 'ready-after-2'
        );
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id,
            name,
            models: [{ model: 'tts-rt-v2', status: 'processing' }],
          })
        );
        return;
      }

      if (req.method === 'GET' && url.startsWith('/v1/voices/')) {
        const id = decodeURIComponent(url.slice('/v1/voices/'.length));
        const count = (voicePollCounts.get(id) ?? 0) + 1;
        voicePollCounts.set(id, count);
        const mode = voiceModeById.get(id) ?? 'ready-after-2';
        const status =
          mode === 'fail'
            ? 'failed'
            : count >= 2
            ? 'ready'
            : 'processing';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id,
            name: id,
            models: [
              {
                model: 'tts-rt-v2',
                status,
                error_message: mode === 'fail' ? 'Low SNR audio' : null,
              },
            ],
          })
        );
        return;
      }

      if (req.method === 'DELETE' && url.startsWith('/v1/voices/')) {
        const id = decodeURIComponent(url.slice('/v1/voices/'.length));
        deletedIds.push(id);
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(404);
      res.end();
    },
    async (baseUrl) => {
      const manager = new SonioxEphemeralVoiceManager({
        apiKey: 'sx_mgr_key',
        sessionTag: 'gathering-1',
        maxClones: 2,
        baseUrl,
        pollTimeoutMs: 2_000,
        pollIntervalMs: 15,
      });

      const samplePcm = Buffer.alloc(1_600, 0x11);

      // 1. Failing speaker is auto-deleted and triggers onFailed without locking a slot
      let failedReason = '';
      const failedDone = new Promise<void>((resolve) => {
        const accepted = manager.enrollSpeakerVoice('fail-spk', samplePcm, 16000, {
          onFailed: (reason) => {
            failedReason = reason;
            resolve();
          },
        });
        assert.equal(accepted, true);
      });
      await failedDone;
      assert.ok(failedReason.length > 0);
      assert.equal(manager.getClonedVoiceId('fail-spk'), undefined);
      assert.deepEqual(deletedIds, ['v_1']);

      // 2. Enroll 2 valid speakers up to maxClones=2; duplicate & 3rd speaker rejected
      const readyEvents: Array<{ speaker: string; voiceId: string }> = [];
      let resolveSpk1!: () => void;
      let resolveSpk2!: () => void;
      const spk1Done = new Promise<void>((r) => {
        resolveSpk1 = r;
      });
      const spk2Done = new Promise<void>((r) => {
        resolveSpk2 = r;
      });

      assert.equal(
        manager.enrollSpeakerVoice('1', samplePcm, 16000, {
          onReady: (voiceId) => {
            readyEvents.push({ speaker: '1', voiceId });
            resolveSpk1();
          },
        }),
        true
      );
      // Duplicate while cloning -> rejected
      assert.equal(manager.enrollSpeakerVoice('1', samplePcm, 16000), false);
      // Not ready yet while polling
      assert.equal(manager.getClonedVoiceId('1'), undefined);

      assert.equal(
        manager.enrollSpeakerVoice('2', samplePcm, 16000, {
          onReady: (voiceId) => {
            readyEvents.push({ speaker: '2', voiceId });
            resolveSpk2();
          },
        }),
        true
      );
      // maxClones = 2 reached -> speaker 3 rejected
      assert.equal(manager.enrollSpeakerVoice('3', samplePcm, 16000), false);

      await Promise.all([spk1Done, spk2Done]);
      assert.equal(manager.getClonedVoiceId('1'), 'v_2');
      assert.equal(manager.getClonedVoiceId('2'), 'v_3');
      // Duplicate after ready -> rejected
      assert.equal(manager.enrollSpeakerVoice('1', samplePcm, 16000), false);
      assert.equal(readyEvents.length, 2);

      // 3. cleanupAll deletes every tracked voice and is idempotent across concurrent/repeated calls
      await Promise.all([manager.cleanupAll(), manager.cleanupAll()]);
      await manager.cleanupAll();

      assert.equal(manager.getClonedVoiceId('1'), undefined);
      assert.equal(manager.getClonedVoiceId('2'), undefined);
      assert.equal(manager.enrollSpeakerVoice('4', samplePcm, 16000), false);

      assert.deepEqual([...createdIds].sort(), ['v_1', 'v_2', 'v_3']);
      // Exactly one DELETE per created voice (v_1 auto-deleted on failure, v_2 & v_3 on cleanupAll)
      assert.deepEqual([...deletedIds].sort(), ['v_1', 'v_2', 'v_3']);
      assert.equal(deletedIds.length, 3);
    }
  );
});

test('SonioxEphemeralVoiceManager cleanupAll deletes voices created right before/during mid-flight close without hanging', async () => {
  const deletedIds: string[] = [];
  let resolvePollStarted!: () => void;
  const pollStarted = new Promise<void>((r) => {
    resolvePollStarted = r;
  });
  let resolveUploadStarted!: () => void;
  const uploadStarted = new Promise<void>((r) => {
    resolveUploadStarted = r;
  });
  const openResponses: http.ServerResponse[] = [];
  let postCount = 0;

  await withMockServer(
    async (req, res) => {
      const url = req.url ?? '';
      if (req.method === 'POST' && url === '/v1/voices') {
        postCount += 1;
        await readRequestBuffer(req);
        if (postCount === 1) {
          // Speaker 1: POST succeeds immediately; GET polling will stay processing
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'v_midpoll',
              name: 'midpoll',
              models: [{ model: 'tts-rt-v2', status: 'processing' }],
            })
          );
          return;
        }
        // Speaker 2: POST hangs mid-upload until aborted by cleanupAll
        openResponses.push(res);
        resolveUploadStarted();
        return;
      }

      if (req.method === 'GET' && url === '/v1/voices/v_midpoll') {
        resolvePollStarted();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'v_midpoll',
            name: 'midpoll',
            models: [{ model: 'tts-rt-v2', status: 'processing' }],
          })
        );
        return;
      }

      if (req.method === 'DELETE' && url.startsWith('/v1/voices/')) {
        const id = decodeURIComponent(url.slice('/v1/voices/'.length));
        deletedIds.push(id);
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(404);
      res.end();
    },
    async (baseUrl) => {
      const manager = new SonioxEphemeralVoiceManager({
        apiKey: 'sx_midflight_key',
        sessionTag: 'midflight',
        baseUrl,
        uploadTimeoutMs: 10_000,
        pollTimeoutMs: 10_000,
        pollIntervalMs: 5_000,
      });

      const samplePcm = Buffer.alloc(800, 0x33);
      let readyCalled = false;
      let failedCalled = false;

      assert.equal(
        manager.enrollSpeakerVoice('spk-poll', samplePcm, 16000, {
          onReady: () => {
            readyCalled = true;
          },
          onFailed: () => {
            failedCalled = true;
          },
        }),
        true
      );
      await pollStarted;

      assert.equal(
        manager.enrollSpeakerVoice('spk-upload', samplePcm, 16000, {
          onReady: () => {
            readyCalled = true;
          },
          onFailed: () => {
            failedCalled = true;
          },
        }),
        true
      );
      await uploadStarted;

      const startedCleanup = Date.now();
      await manager.cleanupAll();
      const cleanupElapsedMs = Date.now() - startedCleanup;

      for (const openRes of openResponses) {
        if (!openRes.writableEnded) openRes.end();
      }

      assert.ok(
        cleanupElapsedMs < 1_000,
        `Expected cleanupAll to abort mid-flight requests promptly, took ${cleanupElapsedMs}ms`
      );
      assert.deepEqual(deletedIds, ['v_midpoll']);
      assert.equal(readyCalled, false);
      assert.equal(failedCalled, false);
      assert.equal(manager.getClonedVoiceId('spk-poll'), undefined);
    }
  );
});

test('SonioxEphemeralVoiceManager handles immediate POST ready/failed responses and upload HTTP errors cleanly', async () => {
  const deletedIds: string[] = [];
  let getCalls = 0;

  await withMockServer(
    async (req, res) => {
      const url = req.url ?? '';
      if (req.method === 'POST' && url === '/v1/voices') {
        const raw = await readRequestBuffer(req);
        const parts = parseMultipartFormData(req.headers['content-type'], raw);
        const name =
          parts.find((p) => p.name === 'name')?.body.toString('utf8') ?? '';

        if (name.includes('instant-ready')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'v_instant_ready',
              name,
              models: [{ model: 'tts-rt-v2', status: 'ready' }],
            })
          );
          return;
        }
        if (name.includes('instant-fail')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'v_instant_fail',
              name,
              models: [
                {
                  model: 'tts-rt-v2',
                  status: 'error',
                  error_message: 'Unsupported audio clip',
                },
              ],
            })
          );
          return;
        }
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'Internal clone failure' }));
        return;
      }

      if (req.method === 'GET' && url.startsWith('/v1/voices/')) {
        getCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'unexpected', name: 'unexpected' }));
        return;
      }

      if (req.method === 'DELETE' && url.startsWith('/v1/voices/')) {
        deletedIds.push(decodeURIComponent(url.slice('/v1/voices/'.length)));
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(404);
      res.end();
    },
    async (baseUrl) => {
      const manager = new SonioxEphemeralVoiceManager({
        apiKey: 'sx_instant_key',
        sessionTag: '   ',
        baseUrl,
      });
      const pcm = Buffer.alloc(640, 0x15);

      const readyVoiceId = await new Promise<string>((resolve) => {
        assert.equal(
          manager.enrollSpeakerVoice('instant-ready', pcm, 16000, {
            onReady: resolve,
          }),
          true
        );
      });
      assert.equal(readyVoiceId, 'v_instant_ready');
      assert.equal(manager.getClonedVoiceId('instant-ready'), 'v_instant_ready');

      const instantFailReason = await new Promise<string>((resolve) => {
        assert.equal(
          manager.enrollSpeakerVoice('instant-fail', pcm, 16000, {
            onFailed: resolve,
          }),
          true
        );
      });
      assert.equal(instantFailReason, 'Unsupported audio clip');
      assert.equal(manager.getClonedVoiceId('instant-fail'), undefined);

      const uploadErrReason = await new Promise<string>((resolve) => {
        assert.equal(
          manager.enrollSpeakerVoice('upload-err', pcm, 16000, {
            onFailed: resolve,
          }),
          true
        );
      });
      assert.match(uploadErrReason, /HTTP 500.*Internal clone failure/);
      assert.equal(manager.getClonedVoiceId('upload-err'), undefined);

      // Invalid/empty inputs rejected cleanly
      assert.equal(manager.enrollSpeakerVoice('', pcm, 16000), false);
      assert.equal(manager.enrollSpeakerVoice('tiny', Buffer.from([1]), 16000), false);

      await manager.cleanupAll();
      assert.equal(getCalls, 0);
      assert.deepEqual([...deletedIds].sort(), [
        'v_instant_fail',
        'v_instant_ready',
      ]);
    }
  );
});

test('SonioxEphemeralVoiceManager upsamples 8 kHz HFP PCM16 to a 16 kHz WAV and leaves >=16 kHz PCM untouched', async () => {
  const uploadedWavByName = new Map<string, Buffer>();
  let nextVoiceId = 0;

  await withMockServer(
    async (req, res) => {
      const url = req.url ?? '';
      if (req.method === 'POST' && url === '/v1/voices') {
        const raw = await readRequestBuffer(req);
        const parts = parseMultipartFormData(req.headers['content-type'], raw);
        const name =
          parts.find((p) => p.name === 'name')?.body.toString('utf8') ?? '';
        const wav = parts.find((p) => p.name === 'file')?.body;
        assert.ok(wav, 'Expected WAV file part');
        uploadedWavByName.set(name, wav);
        nextVoiceId += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `v_up_${nextVoiceId}`,
            name,
            models: [{ model: 'tts-rt-v2', status: 'ready' }],
          })
        );
        return;
      }
      if (req.method === 'DELETE' && url.startsWith('/v1/voices/')) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    },
    async (baseUrl) => {
      const manager = new SonioxEphemeralVoiceManager({
        apiKey: 'sx_upsample_key',
        sessionTag: 'upsample',
        baseUrl,
      });

      const pcm8k = Buffer.alloc(800 * 2);
      for (let i = 0; i < 800; i++) {
        const sample = Math.sin((2 * Math.PI * 440 * i) / 8000) * 12000;
        pcm8k.writeInt16LE(Math.round(sample), i * 2);
      }
      const pcm16k = Buffer.alloc(800 * 2);
      for (let i = 0; i < 800; i++) {
        const sample = Math.sin((2 * Math.PI * 440 * i) / 16000) * 12000;
        pcm16k.writeInt16LE(Math.round(sample), i * 2);
      }

      await new Promise<void>((resolve) => {
        assert.equal(
          manager.enrollSpeakerVoice('8k', pcm8k, 8000, {
            onReady: () => resolve(),
          }),
          true
        );
      });
      await new Promise<void>((resolve) => {
        assert.equal(
          manager.enrollSpeakerVoice('16k', pcm16k, 16000, {
            onReady: () => resolve(),
          }),
          true
        );
      });

      const wav8k = uploadedWavByName.get('khuu-upsample-spk-8k');
      const wav16k = uploadedWavByName.get('khuu-upsample-spk-16k');
      assert.ok(wav8k, 'Expected 8k upload');
      assert.ok(wav16k, 'Expected 16k upload');

      // 8 kHz (40 ms) -> 16 kHz (80 ms): doubled sample count, 16 kHz header
      assert.equal(wav8k.subarray(0, 4).toString('ascii'), 'RIFF');
      assert.equal(wav8k.readUInt32LE(24), 16000);
      assert.equal(wav8k.readUInt32LE(28), 16000 * 2);
      assert.equal(wav8k.readUInt32LE(40), 800 * 4);
      assert.equal(wav8k.byteLength, 44 + 800 * 4);

      // >= 16 kHz bypasses resampling with zero extra copy
      assert.equal(wav16k.readUInt32LE(24), 16000);
      assert.equal(wav16k.readUInt32LE(40), pcm16k.byteLength);
      assert.deepEqual(wav16k.subarray(44), pcm16k);

      await manager.cleanupAll();
    }
  );
});

test('waitForSonioxVoiceReady survives transient poll errors, resets consecutive error count, and fails after >3 consecutive errors', async () => {
  const callsByVoice = new Map<string, number>();

  await withMockServer(
    (req, res) => {
      const url = req.url ?? '';
      const voiceId = url.startsWith('/v1/voices/')
        ? decodeURIComponent(url.slice('/v1/voices/'.length))
        : '';
      const calls = (callsByVoice.get(voiceId) ?? 0) + 1;
      callsByVoice.set(voiceId, calls);

      if (voiceId === 'flaky') {
        // First two polls fail transiently (503, 429), then processing, then ready
        if (calls === 1) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ message: 'upstream unavailable' }));
          return;
        }
        if (calls === 2) {
          res.writeHead(429, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ message: 'rate limited' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'flaky',
            name: 'flaky',
            models: [
              {
                model: 'tts-rt-v2',
                status: calls === 3 ? 'processing' : 'ready',
              },
            ],
          })
        );
        return;
      }

      if (voiceId === 'reset') {
        // Two failures, a successful status, then two more failures must still survive
        if (calls <= 2 || (calls >= 4 && calls <= 5)) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ message: 'blip' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'reset',
            name: 'reset',
            models: [
              {
                model: 'tts-rt-v2',
                status: calls === 6 ? 'ready' : 'processing',
              },
            ],
          })
        );
        return;
      }

      // Always failing voice
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'bad gateway' }));
    },
    async (baseUrl) => {
      const flakyReady = await waitForSonioxVoiceReady({
        apiKey: 'sx_key',
        voiceId: 'flaky',
        baseUrl,
        timeoutMs: 2_000,
        pollIntervalMs: 10,
      });
      assert.equal(flakyReady, true);
      assert.equal(callsByVoice.get('flaky'), 4);

      const resetReady = await waitForSonioxVoiceReady({
        apiKey: 'sx_key',
        voiceId: 'reset',
        baseUrl,
        timeoutMs: 2_000,
        pollIntervalMs: 10,
      });
      assert.equal(resetReady, true);
      assert.equal(callsByVoice.get('reset'), 6);

      const failed = await waitForSonioxVoiceReady({
        apiKey: 'sx_key',
        voiceId: 'always-down',
        baseUrl,
        timeoutMs: 2_000,
        pollIntervalMs: 10,
      });
      assert.equal(failed, false);
      // 3 consecutive errors tolerated; 4th consecutive error returns false
      assert.equal(callsByVoice.get('always-down'), 4);
    }
  );
});

test('waitForSonioxVoiceReady ramps the first three pending polls at <= 300ms before using pollIntervalMs', async () => {
  let calls = 0;

  await withMockServer(
    (_req, res) => {
      calls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'voice_fast_ramp',
          name: 'fast-ramp',
          models: [
            {
              model: 'tts-rt-v2',
              status: calls < 2 ? 'processing' : 'ready',
            },
          ],
        })
      );
    },
    async (baseUrl) => {
      const startedAt = Date.now();
      const ready = await waitForSonioxVoiceReady({
        apiKey: 'sx_key',
        voiceId: 'voice_fast_ramp',
        baseUrl,
        timeoutMs: 3_000,
        pollIntervalMs: 1_200,
      });
      const elapsedMs = Date.now() - startedAt;
      assert.equal(ready, true);
      assert.equal(calls, 2);
      assert.ok(
        elapsedMs < 800,
        `Expected fast-ramp readiness well under 800ms, got ${elapsedMs}ms`
      );
    }
  );
});

function makeSinePcm16(
  durationSec: number,
  sampleRate: number,
  frequencyHz = 440,
  amplitude = 12000
): Buffer {
  const sampleCount = Math.round(durationSec * sampleRate);
  const pcm = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i++) {
    const sample = Math.sin((2 * Math.PI * frequencyHz * i) / sampleRate) * amplitude;
    pcm.writeInt16LE(Math.round(sample), i * 2);
  }
  return pcm;
}

function buildWavWithChunks(params: {
  sampleRate: number;
  numChannels: number;
  bitsPerSample?: number;
  audioFormat?: number;
  data: Buffer;
  extraChunks?: Array<{ id: string; data: Buffer }>;
  includeFmt?: boolean;
  includeData?: boolean;
}): Buffer {
  const bitsPerSample = params.bitsPerSample ?? 16;
  const audioFormat = params.audioFormat ?? 1;
  const fmtData = Buffer.alloc(16);
  fmtData.writeUInt16LE(audioFormat, 0);
  fmtData.writeUInt16LE(params.numChannels, 2);
  fmtData.writeUInt32LE(params.sampleRate, 4);
  fmtData.writeUInt32LE(
    params.sampleRate * params.numChannels * (bitsPerSample / 8),
    8
  );
  fmtData.writeUInt16LE(params.numChannels * (bitsPerSample / 8), 12);
  fmtData.writeUInt16LE(bitsPerSample, 14);

  const chunkBuffers: Buffer[] = [];
  const pushChunk = (id: string, body: Buffer) => {
    const header = Buffer.alloc(8);
    header.write(id, 0, 'ascii');
    header.writeUInt32LE(body.byteLength, 4);
    chunkBuffers.push(header, body);
    if (body.byteLength % 2 === 1) {
      chunkBuffers.push(Buffer.from([0]));
    }
  };

  if (params.includeFmt !== false) {
    pushChunk('fmt ', fmtData);
  }
  for (const extra of params.extraChunks ?? []) {
    pushChunk(extra.id, extra.data);
  }
  if (params.includeData !== false) {
    pushChunk('data', params.data);
  }

  const body = Buffer.concat(chunkBuffers);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(4 + body.byteLength, 4);
  header.write('WAVE', 8, 'ascii');
  return Buffer.concat([header, body]);
}

test('prepareSonioxCloneUploadWav upsamples 8 kHz PCM16 to a 16 kHz WAV and preserves >=16 kHz PCM', () => {
  const pcm8k = makeSinePcm16(0.1, 8000, 440, 12000);
  const wavFrom8k = prepareSonioxCloneUploadWav(pcm8k, 8000);
  assert.equal(wavFrom8k.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wavFrom8k.readUInt32LE(24), 16_000);
  assert.equal(wavFrom8k.readUInt32LE(28), 16_000 * 2);
  const frames8k = pcm8k.byteLength / 2;
  assert.equal(wavFrom8k.readUInt32LE(40), frames8k * 4);

  const pcm16k = makeSinePcm16(0.1, 16_000, 440, 12000);
  const wavFrom16k = prepareSonioxCloneUploadWav(pcm16k, 16_000);
  assert.equal(wavFrom16k.readUInt32LE(24), 16_000);
  assert.equal(wavFrom16k.readUInt32LE(40), pcm16k.byteLength);
  assert.deepEqual(wavFrom16k.subarray(44), pcm16k);
});

test('normalizeEnrollmentAudioToWav accepts raw mono PCM16 with fallback sample rate and upsamples <16 kHz', () => {
  const pcm8k = makeSinePcm16(2, 8000, 440, 12000);
  const normalized = normalizeEnrollmentAudioToWav(pcm8k, 8000);
  assert.ok(!('error' in normalized), `Unexpected error: ${'error' in normalized ? normalized.error : ''}`);
  if ('error' in normalized) return;
  assert.equal(normalized.sampleRate, 8000);
  assert.equal(normalized.durationSec, 2);
  const wav = normalized.wavBuffer;
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wav.readUInt32LE(24), 16_000);
  assert.equal(wav.readUInt32LE(40), pcm8k.byteLength * 2);

  // Odd trailing byte is ignored safely for raw PCM16.
  const oddPcm = Buffer.concat([makeSinePcm16(2, 16000, 440, 12000), Buffer.from([0])]);
  const oddNormalized = normalizeEnrollmentAudioToWav(oddPcm, 16000);
  assert.ok(!('error' in oddNormalized));
});

test('normalizeEnrollmentAudioToWav parses extra WAV chunks and downmixes stereo PCM16 to mono', () => {
  const sampleRate = 16_000;
  const frameCount = sampleRate * 2;
  const stereo = Buffer.alloc(frameCount * 4);
  for (let frame = 0; frame < frameCount; frame++) {
    const base = Math.sin((2 * Math.PI * 300 * frame) / sampleRate) * 8000;
    const left = 6000 + Math.round(base);
    const right = 2000 + Math.round(base);
    stereo.writeInt16LE(left, frame * 4);
    stereo.writeInt16LE(right, frame * 4 + 2);
  }
  const wav = buildWavWithChunks({
    sampleRate,
    numChannels: 2,
    data: stereo,
    extraChunks: [
      { id: 'JUNK', data: Buffer.alloc(7, 0x11) },
      { id: 'LIST', data: Buffer.from('INFOnot-real-metadata', 'ascii') },
      { id: 'FLLR', data: Buffer.alloc(3, 0x22) },
    ],
  });

  const normalized = normalizeEnrollmentAudioToWav(wav);
  assert.ok(!('error' in normalized), `Unexpected error: ${'error' in normalized ? normalized.error : ''}`);
  if ('error' in normalized) return;
  assert.equal(normalized.sampleRate, sampleRate);
  assert.equal(normalized.durationSec, 2);
  const outWav = normalized.wavBuffer;
  assert.equal(outWav.readUInt32LE(24), sampleRate);
  assert.equal(outWav.readUInt32LE(40), frameCount * 2);
  // Downmixed sample frames equal the average of the original stereo channels.
  for (const frame of [0, 1, 100, 1000]) {
    const expected = Math.round(
      (stereo.readInt16LE(frame * 4) + stereo.readInt16LE(frame * 4 + 2)) / 2
    );
    assert.equal(outWav.readInt16LE(44 + frame * 2), expected);
  }

  // Same-phase stereo downmix must average to the channel value (1000, 3000 -> 2000).
  const monoFrames = sampleRate * 2;
  const stereoConst = Buffer.alloc(monoFrames * 4);
  for (let frame = 0; frame < monoFrames; frame++) {
    stereoConst.writeInt16LE(1000, frame * 4);
    stereoConst.writeInt16LE(3000, frame * 4 + 2);
  }
  const stereoWav = buildWavWithChunks({
    sampleRate,
    numChannels: 2,
    data: stereoConst,
  });
  const stereoNorm = normalizeEnrollmentAudioToWav(stereoWav);
  assert.ok(!('error' in stereoNorm));
  if ('error' in stereoNorm) return;
  assert.equal(stereoNorm.wavBuffer.readInt16LE(44), 2000);
});

test('normalizeEnrollmentAudioToWav rejects short, long, silent, and unsupported audio with human-friendly errors', () => {
  const shortPcm = makeSinePcm16(1.5, 16_000, 440, 12000);
  const shortRes = normalizeEnrollmentAudioToWav(shortPcm, 16_000);
  assert.ok('error' in shortRes);
  if ('error' in shortRes) assert.match(shortRes.error, /too short/i);

  const longPcm = makeSinePcm16(31, 8000, 440, 12000);
  const longRes = normalizeEnrollmentAudioToWav(longPcm, 8000);
  assert.ok('error' in longRes);
  if ('error' in longRes) assert.match(longRes.error, /too long/i);

  const silentPcm = Buffer.alloc(16_000 * 2 * 2, 0);
  const silentRes = normalizeEnrollmentAudioToWav(silentPcm, 16_000);
  assert.ok('error' in silentRes);
  if ('error' in silentRes) assert.match(silentRes.error, /silent|quiet/i);

  const tinyNoise = Buffer.alloc(16_000 * 2 * 2);
  for (let i = 0; i < tinyNoise.byteLength; i += 2) {
    tinyNoise.writeInt16LE(i % 4 === 0 ? 40 : -40, i);
  }
  const quietRes = normalizeEnrollmentAudioToWav(tinyNoise, 16_000);
  assert.ok('error' in quietRes);
  if ('error' in quietRes) assert.match(quietRes.error, /silent|quiet/i);

  const floatWav = buildWavWithChunks({
    sampleRate: 16_000,
    numChannels: 1,
    audioFormat: 3,
    data: makeSinePcm16(2, 16_000, 440, 12000),
  });
  const formatRes = normalizeEnrollmentAudioToWav(floatWav);
  assert.ok('error' in formatRes);
  if ('error' in formatRes) assert.match(formatRes.error, /PCM|encoding/i);

  const eightBitWav = buildWavWithChunks({
    sampleRate: 16_000,
    numChannels: 1,
    bitsPerSample: 8,
    data: makeSinePcm16(2, 16_000, 440, 12000),
  });
  const bitsRes = normalizeEnrollmentAudioToWav(eightBitWav);
  assert.ok('error' in bitsRes);
  if ('error' in bitsRes) assert.match(bitsRes.error, /16-bit|bit depth/i);

  const missingDataWav = buildWavWithChunks({
    sampleRate: 16_000,
    numChannels: 1,
    data: Buffer.alloc(0),
    includeData: false,
  });
  const dataRes = normalizeEnrollmentAudioToWav(missingDataWav);
  assert.ok('error' in dataRes);
  if ('error' in dataRes) assert.match(dataRes.error, /audio data/i);

  // Raw bytes without a fallback sample rate are rejected clearly.
  const rawNoRate = normalizeEnrollmentAudioToWav(
    makeSinePcm16(2, 16_000, 440, 12000)
  );
  assert.ok('error' in rawNoRate);
  if ('error' in rawNoRate) assert.match(rawNoRate.error, /WAV/i);

  const truncatedRiff = normalizeEnrollmentAudioToWav(Buffer.from('RIFFxxxx', 'ascii'));
  assert.ok('error' in truncatedRiff);
});

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 1_000,
  label = 'condition'
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test('createSonioxClonedVoice rejects invalid JSON, non-object payloads, and applies id/name/models fallbacks', async () => {
  const wav = pcm16BufferToWavBuffer(Buffer.alloc(64, 0x11), 16000);
  const invalidJsonBodies = ['not-json{', ''];
  for (const body of invalidJsonBodies) {
    await withMockServer(
      (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(body);
      },
      async (baseUrl) => {
        await assert.rejects(
          () =>
            createSonioxClonedVoice({
              apiKey: 'sx_bad_json',
              name: 'voice',
              wavBuffer: wav,
              baseUrl,
            }),
          {
            message: 'Soniox voice clone upload returned invalid JSON.',
          }
        );
      }
    );
  }

  for (const body of ['null', '"hello"', '42', 'true']) {
    await withMockServer(
      (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(body);
      },
      async (baseUrl) => {
        await assert.rejects(
          () =>
            createSonioxClonedVoice({
              apiKey: 'sx_non_object',
              name: 'voice',
              wavBuffer: wav,
              baseUrl,
            }),
          {
            message: 'Soniox voice clone upload returned an unexpected payload.',
          }
        );
      }
    );
  }

  // Arrays pass the object check but fail the id check.
  await withMockServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('[]');
    },
    async (baseUrl) => {
      await assert.rejects(
        () =>
          createSonioxClonedVoice({
            apiKey: 'sx_array_payload',
            name: 'voice',
            wavBuffer: wav,
            baseUrl,
          }),
        { message: 'Soniox voice clone response is missing a valid voice id.' }
      );
    }
  );

  // Trimmed id, fallback sanitized name, and omitted non-array models.
  await withMockServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: '  voice_trimmed  ',
          name: '   ',
          models: 'not-an-array',
        })
      );
    },
    async (baseUrl) => {
      const created = await createSonioxClonedVoice({
        apiKey: 'sx_fallback_meta',
        name: '  My Voice  ',
        wavBuffer: wav,
        baseUrl,
      });
      assert.equal(created.id, 'voice_trimmed');
      assert.equal(created.name, 'My Voice');
      assert.equal('models' in created, false);
    }
  );

  // Models normalize only valid entries and field types, keeping empty objects for non-object items.
  await withMockServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'voice_models',
          name: 123,
          models: [
            null,
            'skip',
            {
              model: 'tts-rt-v2',
              status: 'processing',
              error_type: null,
              error_message: 'x',
              extra: 'ignored',
            },
            { status: 7, error_type: 9 },
          ],
        })
      );
    },
    async (baseUrl) => {
      const created = await createSonioxClonedVoice({
        apiKey: 'sx_models_norm',
        name: 'Fallback Name',
        wavBuffer: wav,
        baseUrl,
      });
      assert.equal(created.id, 'voice_models');
      assert.equal(created.name, 'Fallback Name');
      assert.deepEqual(created.models, [
        {
          model: 'tts-rt-v2',
          status: 'processing',
          error_type: null,
          error_message: 'x',
        },
        {},
      ]);
    }
  );
});

test('createSonioxClonedVoice and getSonioxVoiceStatus enforce request timeouts and external abort signals', async () => {
  const wav = pcm16BufferToWavBuffer(Buffer.alloc(64, 0x22), 16000);
  let requestCount = 0;
  const openResponses: http.ServerResponse[] = [];
  await withMockServer(
    (_req, res) => {
      requestCount += 1;
      openResponses.push(res);
    },
    async (baseUrl) => {
      await assert.rejects(
        () =>
          createSonioxClonedVoice({
            apiKey: 'sx_timeout_create',
            name: 'timeout',
            wavBuffer: wav,
            baseUrl,
            timeoutMs: 25,
          }),
        /Soniox voice clone upload timed out after 25ms\.|aborted/i
      );
      await assert.rejects(
        () =>
          getSonioxVoiceStatus({
            apiKey: 'sx_timeout_status',
            voiceId: 'v1',
            baseUrl,
            timeoutMs: 25,
          }),
        /Soniox voice status request timed out after 25ms\.|aborted/i
      );

      const abortCreate = new AbortController();
      const createPromise = createSonioxClonedVoice({
        apiKey: 'sx_abort_create',
        name: 'abort',
        wavBuffer: wav,
        baseUrl,
        timeoutMs: 2_000,
        signal: abortCreate.signal,
      });
      await waitForCondition(
        () => requestCount >= 3,
        1_000,
        'create request started'
      );
      abortCreate.abort(new Error('stop-create'));
      await assert.rejects(() => createPromise, /stop-create|aborted/i);

      const abortStatus = new AbortController();
      const statusPromise = getSonioxVoiceStatus({
        apiKey: 'sx_abort_status',
        voiceId: 'v2',
        baseUrl,
        timeoutMs: 2_000,
        signal: abortStatus.signal,
      });
      await waitForCondition(
        () => requestCount >= 4,
        1_000,
        'status request started'
      );
      abortStatus.abort(new Error('stop-status'));
      await assert.rejects(() => statusPromise, /stop-status|aborted/i);

      const preAborted = new AbortController();
      preAborted.abort(new Error('pre-stop'));
      await assert.rejects(
        () =>
          getSonioxVoiceStatus({
            apiKey: 'sx_pre_aborted',
            voiceId: 'v3',
            baseUrl,
            signal: preAborted.signal,
          }),
        /pre-stop|aborted/i
      );
    }
  );
  for (const res of openResponses) {
    if (!res.writableEnded) res.end();
  }
});

test('getSonioxVoiceStatus validates errors and applies id/name/models fallback defaults', async () => {
  await assert.rejects(
    () =>
      getSonioxVoiceStatus({ apiKey: 'unused', voiceId: 'v1' }),
    /Soniox API key is required to check voice status\./
  );
  await assert.rejects(
    () => getSonioxVoiceStatus({ apiKey: 'sx_key', voiceId: '   ' }),
    /Soniox voiceId is required to check voice status\./
  );

  for (const body of ['bad-json', '']) {
    await withMockServer(
      (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(body);
      },
      async (baseUrl) => {
        await assert.rejects(
          () =>
            getSonioxVoiceStatus({
              apiKey: 'sx_status_bad_json',
              voiceId: 'v1',
              baseUrl,
            }),
          {
            message: 'Soniox voice status check returned invalid JSON.',
          }
        );
      }
    );
  }

  for (const body of ['null', '"text"', '7', 'false']) {
    await withMockServer(
      (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(body);
      },
      async (baseUrl) => {
        await assert.rejects(
          () =>
            getSonioxVoiceStatus({
              apiKey: 'sx_status_non_object',
              voiceId: 'v1',
              baseUrl,
            }),
          {
            message:
              'Soniox voice status check returned an unexpected payload.',
          }
        );
      }
    );
  }

  // Missing/blank response id and name fall back to requested id and empty name.
  let responseIndex = 0;
  await withMockServer(
    (_req, res) => {
      responseIndex += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      if (responseIndex === 1) {
        res.end(
          JSON.stringify({
            id: '   ',
            name: 99,
          })
        );
        return;
      }
      res.end(
        JSON.stringify({
          id: '  returned_id  ',
          name: '  Returned Name  ',
          models: [{ model: 'tts-rt-v2', status: 'ready' }],
        })
      );
    },
    async (baseUrl) => {
      const first = await getSonioxVoiceStatus({
        apiKey: 'sx_status_fallback',
        voiceId: 'requested-v',
        baseUrl,
      });
      assert.equal(first.id, 'requested-v');
      assert.equal(first.name, '');
      assert.equal('models' in first, false);

      const second = await getSonioxVoiceStatus({
        apiKey: 'sx_status_explicit',
        voiceId: 'requested-v2',
        baseUrl,
      });
      assert.equal(second.id, 'returned_id');
      assert.equal(second.name, 'Returned Name');
      assert.deepEqual(second.models, [{ model: 'tts-rt-v2', status: 'ready' }]);
    }
  );
});

test('waitForSonioxVoiceReady rejects invalid arguments/timeouts without polling and handles multi-model misses and error-sleep aborts', async () => {
  let calls = 0;
  await withMockServer(
    (_req, res) => {
      calls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'v_multi',
          name: 'multi',
          models: [
            { model: 'other-model', status: 'ready' },
            { model: 'another-model', status: 'ready' },
          ],
        })
      );
    },
    async (baseUrl) => {
      const preAborted = new AbortController();
      preAborted.abort();
      for (const params of [
        { apiKey: '', voiceId: 'v' },
        { apiKey: 'unused', voiceId: 'v' },
        { apiKey: 'sx_key', voiceId: '' },
        { apiKey: 'sx_key', voiceId: '   ' },
        { apiKey: 'sx_key', voiceId: 'v', timeoutMs: 0 },
        { apiKey: 'sx_key', voiceId: 'v', timeoutMs: -5 },
        { apiKey: 'sx_key', voiceId: 'v', signal: preAborted.signal },
      ]) {
        const ready = await waitForSonioxVoiceReady({
          ...params,
          baseUrl,
          timeoutMs: params.timeoutMs ?? 100,
        });
        assert.equal(ready, false);
      }
      assert.equal(calls, 0);

      // Multi-model payload with no matching targetModel remains pending until timeout.
      const ready = await waitForSonioxVoiceReady({
        apiKey: 'sx_key',
        voiceId: 'v_multi',
        targetModel: 'tts-rt-v2',
        baseUrl,
        timeoutMs: 70,
        pollIntervalMs: 10,
      });
      assert.equal(ready, false);
      assert.ok(calls >= 2, `expected multiple pending polls, got ${calls}`);
    }
  );

  let errorCalls = 0;
  await withMockServer(
    (_req, res) => {
      errorCalls += 1;
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error_message: 'temporary failure' }));
    },
    async (baseUrl) => {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 25);
      const startedAt = Date.now();
      const ready = await waitForSonioxVoiceReady({
        apiKey: 'sx_key',
        voiceId: 'v_error',
        baseUrl,
        timeoutMs: 5_000,
        pollIntervalMs: 1_000,
        signal: ac.signal,
      });
      assert.equal(ready, false);
      assert.ok(Date.now() - startedAt < 300, 'abort should wake error backoff sleep promptly');
      assert.equal(errorCalls, 1);
    }
  );
});

test('deleteSonioxClonedVoice rejects blank arguments and returns false on timeout without throwing', async () => {
  let calls = 0;
  await withMockServer(
    (_req, _res) => {
      calls += 1;
      // Hold the delete response so timeoutMs aborts fetch.
    },
    async (baseUrl) => {
      for (const params of [
        { apiKey: '', voiceId: 'v1' },
        { apiKey: 'unused', voiceId: 'v1' },
        { apiKey: 'sx_key', voiceId: '' },
        { apiKey: 'sx_key', voiceId: '   ' },
      ]) {
        assert.equal(
          await deleteSonioxClonedVoice({ ...params, baseUrl }),
          false
        );
      }
      assert.equal(calls, 0);
      const startedAt = Date.now();
      assert.equal(
        await deleteSonioxClonedVoice({
          apiKey: 'sx_key',
          voiceId: 'v-timeout',
          baseUrl,
          timeoutMs: 25,
        }),
        false
      );
      assert.ok(Date.now() - startedAt < 500);
      assert.equal(calls, 1);
    }
  );
});

test('normalizeEnrollmentAudioToWav rejects malformed and truncated WAV chunks with specific errors', () => {
  const pcm = makeSinePcm16(2, 16_000, 440, 12_000);
  const valid = buildWavWithChunks({
    sampleRate: 16_000,
    numChannels: 1,
    data: pcm,
  });

  // fmt chunk declared smaller than 16 bytes.
  const smallFmt = Buffer.from(valid);
  smallFmt.writeUInt32LE(12, 16);
  const smallFmtRes = normalizeEnrollmentAudioToWav(smallFmt);
  assert.ok('error' in smallFmtRes);
  if ('error' in smallFmtRes) {
    assert.equal(
      smallFmtRes.error,
      'WAV file is missing a valid format header.'
    );
  }

  // File truncated in the middle of the fmt payload.
  const truncatedFmtRes = normalizeEnrollmentAudioToWav(valid.subarray(0, 30));
  assert.ok('error' in truncatedFmtRes);
  if ('error' in truncatedFmtRes) {
    assert.equal(
      truncatedFmtRes.error,
      'WAV file is missing a valid format header.'
    );
  }

  const noFmtRes = normalizeEnrollmentAudioToWav(
    buildWavWithChunks({
      sampleRate: 16_000,
      numChannels: 1,
      data: pcm,
      includeFmt: false,
    })
  );
  assert.ok('error' in noFmtRes);
  if ('error' in noFmtRes) {
    assert.equal(noFmtRes.error, 'WAV file is missing a valid format header.');
  }

  const noDataRes = normalizeEnrollmentAudioToWav(
    buildWavWithChunks({
      sampleRate: 16_000,
      numChannels: 1,
      data: pcm,
      includeData: false,
    })
  );
  assert.ok('error' in noDataRes);
  if ('error' in noDataRes) {
    assert.equal(noDataRes.error, 'WAV file is missing audio data.');
  }

  // Declared data size 0 yields frameCount 0.
  const zeroData = Buffer.from(valid);
  zeroData.writeUInt32LE(0, 40);
  const zeroDataRes = normalizeEnrollmentAudioToWav(zeroData);
  assert.ok('error' in zeroDataRes);
  if ('error' in zeroDataRes) {
    assert.equal(zeroDataRes.error, 'No audio was recorded. Please try again.');
  }

  // Declared data size smaller than available bytes uses only declared bytes.
  const declaredTruncation = Buffer.from(valid);
  declaredTruncation.writeUInt32LE(1000, 40);
  const declaredRes = normalizeEnrollmentAudioToWav(declaredTruncation);
  assert.ok('error' in declaredRes);
  if ('error' in declaredRes) {
    assert.equal(
      declaredRes.error,
      'Audio clip is too short. Please record at least 2 seconds of clear speech.'
    );
  }

  // RIFF magic with malformed outer WAV header.
  for (const raw of [Buffer.from('RIFF'), Buffer.from('RIFF1234AVI ', 'ascii')]) {
    const res = normalizeEnrollmentAudioToWav(raw);
    assert.ok('error' in res);
    if ('error' in res) {
      assert.equal(
        res.error,
        'Unsupported audio file. Please upload a valid PCM WAV recording.'
      );
    }
  }

  // Chunk with overflowing declared size prevents later data chunk discovery.
  const fmtBody = Buffer.alloc(16);
  fmtBody.writeUInt16LE(1, 0);
  fmtBody.writeUInt16LE(1, 2);
  fmtBody.writeUInt32LE(16_000, 4);
  fmtBody.writeUInt32LE(32_000, 8);
  fmtBody.writeUInt16LE(2, 12);
  fmtBody.writeUInt16LE(16, 14);
  const overflow = Buffer.alloc(12 + 8 + 16 + 8);
  overflow.write('RIFF', 0, 'ascii');
  overflow.writeUInt32LE(overflow.length - 8, 4);
  overflow.write('WAVE', 8, 'ascii');
  overflow.write('fmt ', 12, 'ascii');
  overflow.writeUInt32LE(16, 16);
  fmtBody.copy(overflow, 20);
  overflow.write('JUNK', 36, 'ascii');
  overflow.writeUInt32LE(0xffffffff, 40);
  const overflowRes = normalizeEnrollmentAudioToWav(overflow);
  assert.ok('error' in overflowRes);
  if ('error' in overflowRes) {
    assert.equal(overflowRes.error, 'WAV file is missing audio data.');
  }

  // fmt chunk larger than 16 bytes is accepted using the first 16 bytes.
  const fmtExtra = Buffer.alloc(12 + 8 + 18 + 8 + pcm.length);
  fmtExtra.write('RIFF', 0, 'ascii');
  fmtExtra.writeUInt32LE(fmtExtra.length - 8, 4);
  fmtExtra.write('WAVE', 8, 'ascii');
  fmtExtra.write('fmt ', 12, 'ascii');
  fmtExtra.writeUInt32LE(18, 16);
  fmtBody.copy(fmtExtra, 20);
  fmtExtra.write('data', 38, 'ascii');
  fmtExtra.writeUInt32LE(pcm.length, 42);
  pcm.copy(fmtExtra, 46);
  const fmtExtraRes = normalizeEnrollmentAudioToWav(fmtExtra);
  assert.ok(!('error' in fmtExtraRes));

  // Invalid channel count and sample-rate bounds.
  const zeroChannels = buildWavWithChunks({
    sampleRate: 16_000,
    numChannels: 0,
    data: pcm,
  });
  const zeroChannelsRes = normalizeEnrollmentAudioToWav(zeroChannels);
  assert.ok('error' in zeroChannelsRes);
  if ('error' in zeroChannelsRes) {
    assert.equal(zeroChannelsRes.error, 'WAV file has an invalid channel count.');
  }
  const zeroRate = buildWavWithChunks({
    sampleRate: 0,
    numChannels: 1,
    data: pcm,
  });
  const zeroRateRes = normalizeEnrollmentAudioToWav(zeroRate);
  assert.ok('error' in zeroRateRes);
  if ('error' in zeroRateRes) {
    assert.equal(zeroRateRes.error, 'WAV file has an invalid sample rate.');
  }
  for (const badRate of [3999, 192_001]) {
    const rateRes = normalizeEnrollmentAudioToWav(
      buildWavWithChunks({
        sampleRate: badRate,
        numChannels: 1,
        data: pcm,
      })
    );
    assert.ok('error' in rateRes);
    if ('error' in rateRes) {
      assert.equal(rateRes.error, 'WAV file has an unsupported sample rate.');
    }
  }
});

test('normalizeEnrollmentAudioToWav averages multi-channel audio with rounding, trims partial frames, and validates raw buffers', () => {
  const sampleRate = 16_000;
  const frameCount = sampleRate * 2;
  const stereo = Buffer.alloc(frameCount * 4);
  const half = frameCount / 2;
  for (let frame = 0; frame < frameCount; frame++) {
    if (frame < half) {
      stereo.writeInt16LE(1000, frame * 4);
      stereo.writeInt16LE(1001, frame * 4 + 2);
    } else {
      stereo.writeInt16LE(-1000, frame * 4);
      stereo.writeInt16LE(-1001, frame * 4 + 2);
    }
  }
  const withTrailingByte = Buffer.concat([stereo, Buffer.from([0x7f])]);
  const stereoWav = buildWavWithChunks({
    sampleRate,
    numChannels: 2,
    data: withTrailingByte,
  });
  const stereoNorm = normalizeEnrollmentAudioToWav(stereoWav);
  assert.ok(!('error' in stereoNorm));
  if ('error' in stereoNorm) return;
  assert.equal(stereoNorm.durationSec, 2);
  assert.equal(stereoNorm.wavBuffer.readUInt32LE(40), frameCount * 2);
  assert.equal(stereoNorm.wavBuffer.readInt16LE(44), 1001);
  assert.equal(stereoNorm.wavBuffer.readInt16LE(44 + half * 2), -1000);

  // Three-channel average 3002 / 3 = 1000.666 -> 1001.
  const tri = Buffer.alloc(frameCount * 6);
  for (let frame = 0; frame < frameCount; frame++) {
    tri.writeInt16LE(1000, frame * 6);
    tri.writeInt16LE(1001, frame * 6 + 2);
    tri.writeInt16LE(1001, frame * 6 + 4);
  }
  const triNorm = normalizeEnrollmentAudioToWav(
    buildWavWithChunks({ sampleRate, numChannels: 3, data: tri })
  );
  assert.ok(!('error' in triNorm));
  if ('error' in triNorm) return;
  assert.equal(triNorm.wavBuffer.readInt16LE(44), 1001);
  assert.equal(triNorm.wavBuffer.readUInt32LE(40), frameCount * 2);

  // Empty/odd raw buffers and unsupported fallback sample rates.
  const emptyRes = normalizeEnrollmentAudioToWav(Buffer.alloc(0));
  assert.ok('error' in emptyRes);
  if ('error' in emptyRes) {
    assert.equal(emptyRes.error, 'No audio was recorded. Please try again.');
  }
  const oneByteRes = normalizeEnrollmentAudioToWav(
    Buffer.from([0x11]),
    16_000
  );
  assert.ok('error' in oneByteRes);
  if ('error' in oneByteRes) {
    assert.equal(oneByteRes.error, 'No audio was recorded. Please try again.');
  }
  const oneSampleRes = normalizeEnrollmentAudioToWav(
    Buffer.from([0x11, 0x22]),
    16_000
  );
  assert.ok('error' in oneSampleRes);
  if ('error' in oneSampleRes) {
    assert.match(oneSampleRes.error, /too short/i);
  }
  for (const badFallback of [3999, 192_001]) {
    const res = normalizeEnrollmentAudioToWav(
      makeSinePcm16(2, 16_000, 440, 12_000),
      badFallback
    );
    assert.ok('error' in res);
    if ('error' in res) {
      assert.equal(res.error, 'Audio has an unsupported sample rate.');
    }
  }
  for (const nonNumber of [
    0,
    -1,
    Number.NaN,
    Infinity,
    undefined,
    '16000',
  ]) {
    const res = normalizeEnrollmentAudioToWav(
      makeSinePcm16(2, 16_000, 440, 12_000),
      nonNumber as unknown as number
    );
    assert.ok('error' in res);
    if ('error' in res) {
      assert.equal(
        res.error,
        'Unsupported audio format. Please upload a valid PCM WAV recording.'
      );
    }
  }

  // Raw fallback ignores a trailing odd byte.
  const oddRaw = Buffer.concat([
    makeSinePcm16(2, 16_000, 440, 12_000),
    Buffer.from([0xff]),
  ]);
  const oddNorm = normalizeEnrollmentAudioToWav(oddRaw, 16_000);
  assert.ok(!('error' in oddNorm));
});

test('prepareSonioxCloneUploadWav bypasses resampling at >=16 kHz and handles invalid/empty inputs', () => {
  const pcm16k = makeSinePcm16(0.05, 16_000, 440, 12_000);
  for (const rate of [16_000, 16_001, 24_000, 48_000]) {
    const wav = prepareSonioxCloneUploadWav(pcm16k, rate);
    assert.equal(wav.readUInt32LE(24), rate);
    assert.equal(wav.readUInt32LE(40), pcm16k.byteLength);
    assert.deepEqual(wav.subarray(44), pcm16k);
  }

  for (const invalidRate of [0, -1, Number.NaN, Infinity]) {
    const wav = prepareSonioxCloneUploadWav(pcm16k, invalidRate);
    assert.equal(wav.readUInt32LE(24), 16_000);
    assert.equal(wav.readUInt32LE(40), pcm16k.byteLength);
    assert.deepEqual(wav.subarray(44), pcm16k);
  }

  // Just below 16 kHz still emits a 16 kHz WAV.
  const justBelow = prepareSonioxCloneUploadWav(pcm16k, 15_999);
  assert.equal(justBelow.readUInt32LE(24), 16_000);
  assert.ok(justBelow.readUInt32LE(40) > 0);
  assert.equal(justBelow.readUInt32LE(40) % 2, 0);

  // Empty PCM at 8 kHz bypasses resampling and keeps the requested 8 kHz header.
  const empty8k = prepareSonioxCloneUploadWav(Buffer.alloc(0), 8_000);
  assert.equal(empty8k.length, 44);
  assert.equal(empty8k.readUInt32LE(24), 8_000);
  assert.equal(empty8k.readUInt32LE(40), 0);

  // Odd trailing byte is ignored during upsampling.
  const oddPcm = Buffer.concat([
    makeSinePcm16(0.05, 8000, 440, 12_000),
    Buffer.from([0x7f]),
  ]);
  const oddWav = prepareSonioxCloneUploadWav(oddPcm, 8_000);
  assert.equal(oddWav.readUInt32LE(24), 16_000);
  assert.equal(oddWav.readUInt32LE(40) % 2, 0);
  assert.equal(oddWav.length, 44 + oddWav.readUInt32LE(40));
});

test('SonioxEphemeralVoiceManager handles maxClones 0, throwing callbacks, polled failure reasons, and delete failures', async () => {
  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  const createdIds: string[] = [];
  const deletedAttempts: string[] = [];
  let postCount = 0;
  let getCalls = 0;
  const pcm = Buffer.alloc(640, 0x15);
  try {
    await withMockServer(
      async (req, res) => {
        const url = req.url ?? '';
        if (req.method === 'POST' && url === '/v1/voices') {
          postCount += 1;
          const raw = await readRequestBuffer(req);
          const parts = parseMultipartFormData(req.headers['content-type'], raw);
          const name =
            parts.find((part) => part.name === 'name')?.body.toString('utf8') ??
            '';
          if (name.includes('cb-ready')) {
            createdIds.push('v_ready');
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                id: 'v_ready',
                name,
                models: [{ model: 'tts-rt-v2', status: 'ready' }],
              })
            );
            return;
          }
          createdIds.push('v_fail');
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'v_fail',
              name,
              models: [{ model: 'tts-rt-v2', status: 'processing' }],
            })
          );
          return;
        }
        if (req.method === 'GET' && url.startsWith('/v1/voices/')) {
          getCalls += 1;
          const id = decodeURIComponent(url.slice('/v1/voices/'.length));
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id,
              name: id,
              models: [
                {
                  model: 'tts-rt-v2',
                  status: 'failed',
                  error_message: 'Polled low SNR failure',
                },
              ],
            })
          );
          return;
        }
        if (req.method === 'DELETE' && url.startsWith('/v1/voices/')) {
          const id = decodeURIComponent(url.slice('/v1/voices/'.length));
          deletedAttempts.push(id);
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ message: 'delete failed' }));
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async (baseUrl) => {
        // maxClones: 0 rejects without touching the network.
        const zeroManager = new SonioxEphemeralVoiceManager({
          apiKey: 'sx_zero_key',
          sessionTag: 'zero',
          maxClones: 0,
          baseUrl,
          pollIntervalMs: 5,
          pollTimeoutMs: 100,
        });
        assert.equal(
          zeroManager.enrollSpeakerVoice('spk', pcm, 16_000),
          false
        );
        assert.equal(postCount, 0);
        await zeroManager.cleanupAll();

        const manager = new SonioxEphemeralVoiceManager({
          apiKey: 'sx_manager_key',
          sessionTag: 'callbacks',
          maxClones: 2,
          baseUrl,
          pollIntervalMs: 5,
          pollTimeoutMs: 500,
        });

        // Throwing onReady is swallowed after marking the speaker ready.
        let readyCalls = 0;
        assert.equal(
          manager.enrollSpeakerVoice('cb-ready', pcm, 16_000, {
            onReady: () => {
              readyCalls += 1;
              throw new Error('onReady boom');
            },
          }),
          true
        );
        await waitForCondition(
          () => manager.getClonedVoiceId('cb-ready') === 'v_ready',
          1_000,
          'throwing onReady enrollment ready'
        );
        assert.equal(readyCalls, 1);
        assert.equal(manager.getClonedVoiceId('cb-ready'), 'v_ready');

        // Polled failed status maps to the generic failure reason; throwing
        // onFailed is swallowed and the voice is auto-deleted.
        let failedCalls = 0;
        let failedReason = '';
        assert.equal(
          manager.enrollSpeakerVoice('cb-fail', pcm, 16_000, {
            onFailed: (reason) => {
              failedCalls += 1;
              failedReason = reason;
              throw new Error('onFailed boom');
            },
          }),
          true
        );
        await waitForCondition(
          () => failedCalls === 1,
          1_000,
          'throwing onFailed polled failure'
        );
        assert.equal(
          failedReason,
          'Soniox cloned voice did not become ready before timeout or failed processing.'
        );
        assert.equal(manager.getClonedVoiceId('cb-fail'), undefined);
        assert.ok(getCalls >= 1);
        await waitForCondition(
          () => deletedAttempts.includes('v_fail'),
          1_000,
          'auto-delete polled failed voice'
        );

        // cleanupAll tolerates HTTP 500 deletes, resolves cleanly, and stays idempotent.
        await manager.cleanupAll();
        assert.equal(manager.getClonedVoiceId('cb-ready'), undefined);
        await manager.cleanupAll();
        assert.deepEqual([...deletedAttempts].sort(), ['v_fail', 'v_ready']);
        assert.deepEqual([...createdIds].sort(), ['v_fail', 'v_ready']);
        assert.ok(
          warnings.some((line) => line.includes('onReady callback threw')),
          `expected onReady warning, got ${warnings.join(' | ')}`
        );
        assert.ok(
          warnings.some((line) => line.includes('onFailed callback threw')),
          `expected onFailed warning, got ${warnings.join(' | ')}`
        );
      }
    );
  } finally {
    console.warn = originalWarn;
  }
});
