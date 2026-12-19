import assert from 'node:assert/strict';
import test from 'node:test';
import { sendWalkiePushNotification } from './pushService.ts';

test('sendWalkiePushNotification validates endpoint, room code, and encryption keys before sending', async () => {
  const base = {
    title: 'Test',
    body: 'Hello',
    roomCode: 'ABCDEF',
    lang: 'en' as const,
    tag: 'khuu-test',
  };

  const badEndpoint = await sendWalkiePushNotification({
    ...base,
    endpoint: 'https://example.com/not-a-push-service',
    p256dh: 'key',
    auth: 'auth',
  });
  assert.equal(badEndpoint.ok, false);
  assert.match(badEndpoint.error ?? '', /recognized browser push service/i);

  const badRoom = await sendWalkiePushNotification({
    ...base,
    roomCode: 'ABC', // normalizes to 3 chars, which is not a valid 6-character room code
    endpoint: 'https://fcm.googleapis.com/fcm/send/example-device-123456',
    p256dh: 'key',
    auth: 'auth',
  });
  assert.equal(badRoom.ok, false);
  assert.match(badRoom.error ?? '', /invalid room code/i);

  const missingKeys = await sendWalkiePushNotification({
    ...base,
    endpoint: 'https://fcm.googleapis.com/fcm/send/example-device-123456',
    p256dh: '',
    auth: '',
  });
  assert.equal(missingKeys.ok, false);
  assert.match(missingKeys.error ?? '', /missing push encryption keys/i);
});
