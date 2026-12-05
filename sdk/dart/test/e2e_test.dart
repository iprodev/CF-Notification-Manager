// End-to-end tests against a running Worker (NM_BASE_URL, NM_API_KEY); see sdk/e2e/run.sh.
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:cf_notifications/cf_notifications.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:test/test.dart';

final base = Platform.environment['NM_BASE_URL'];
final key = Platform.environment['NM_API_KEY'];
final _rnd = Random();
String uniq() =>
    'dart-${DateTime.now().microsecondsSinceEpoch.toRadixString(36)}${_rnd.nextInt(1 << 20).toRadixString(36)}';

void main() {
  test('timeouts become TIMEOUT errors', () async {
    final slow = MockClient((_) => Future.delayed(const Duration(seconds: 2), () => http.Response('{}', 200)));
    final client = NotificationClient('https://x.invalid', timeout: const Duration(milliseconds: 50), httpClient: slow);
    await expectLater(
        client.health(), throwsA(isA<NotificationApiException>().having((e) => e.code, 'code', 'TIMEOUT')));
  });

  test('writes need an apiKey', () async {
    final client = NotificationClient('https://x.invalid');
    await expectLater(client.notify(channel: 'a', title: 't', body: 'b'),
        throwsA(isA<NotificationApiException>().having((e) => e.code, 'code', 'UNAUTHORIZED')));
  });

  test('patch sends nulls for removeUrl/removeData', () async {
    late Map body;
    final mock = MockClient((req) async {
      body = jsonDecode(req.body) as Map;
      return http.Response(
          '{"success":true,"data":{"id":"1","channel":"c","title":"T","body":"b","type":"info","createdAt":1,"expiresAt":2}}',
          200);
    });
    await NotificationClient('https://x.invalid', apiKey: 'k', httpClient: mock)
        .updateNotification('c', '1', title: 'T', removeUrl: true, removeData: true);
    expect(body, {'title': 'T', 'url': null, 'data': null});
  });

  group('end to end', () {
    late NotificationClient admin;
    late NotificationClient reader;
    setUp(() {
      admin = NotificationClient(base!, apiKey: key);
      reader = NotificationClient(base!);
    });

    test('publish, sync, edit, delete and resume', () async {
      final a = uniq(), b = uniq();
      final sync = reader.sync([a, b]);
      var r = await sync.sync();
      expect(r.notifications, isEmpty);
      expect(r.missing.toSet(), {a, b});

      final n1 = await admin.notify(
          channel: a, title: 'One', body: 'first\nsecond', format: 'text', data: {'n': 1}, idempotencyKey: 'k-$a');
      final again = await admin.notify(
          channel: a, title: 'One', body: 'first\nsecond', format: 'text', data: {'n': 1}, idempotencyKey: 'k-$a');
      expect(again.id, n1.id);
      expect(n1.bodyText, 'first\nsecond');

      final sent = await admin.broadcast(
          channels: [a, b], title: 'دو', body: '<b>bold</b><script>x()</script>', type: NotificationType.warning);
      expect(sent.sent, 2);

      r = await sync.sync();
      expect(r.added, hasLength(3));
      expect(r.pollAfter, 5);
      expect(r.notifications.any((n) => n.body.contains('script')), isFalse);
      expect(r.notifications.first.type, NotificationType.warning);

      await admin.updateNotification(a, n1.id, title: 'One!', removeData: true);
      r = await sync.sync();
      expect(r.updated.map((n) => n.title), ['One!']);
      expect(r.updated.single.data, isEmpty);

      await admin.deleteNotification(a, n1.id);
      r = await sync.sync();
      expect(r.removed, [n1.id]);

      expect(await admin.clearChannel(b), 1);
      r = await sync.sync();
      expect(r.removed, hasLength(1));
      expect(r.notifications, hasLength(1));

      final state = jsonDecode(jsonEncode(sync.toJson())) as Map<String, dynamic>;
      final resumed = FeedSync(reader, [b, a], state: state);
      expect(resumed.notifications, hasLength(1));
      expect((await resumed.sync()).changed, isFalse);

      final page = await reader.getNotifications(a, limit: 10);
      expect(page.notifications, hasLength(1));
      expect(await reader.iterateNotifications(a).length, 1);
      expect((await reader.getNotification(a, page.notifications.single.id)).id, page.notifications.single.id);

      expect((await admin.channelStats(a))['total'], 1);
      expect((await admin.listChannels()).any((c) => c.name == a), isTrue);
      expect(await admin.deleteChannel(a), 1);
      expect((await sync.sync()).notifications, isEmpty);
    });

    test('API errors carry code, status and details', () async {
      await expectLater(
          admin.notify(channel: 'BAD NAME', title: 't', body: 'b'),
          throwsA(isA<NotificationApiException>()
              .having((e) => e.code, 'code', 'INVALID_CHANNEL')
              .having((e) => e.status, 'status', 400)));
      await expectLater(admin.notify(channel: 'ok', title: '', body: 'b'),
          throwsA(isA<NotificationApiException>().having((e) => e.details.first['path'], 'path', 'title')));
      await expectLater(NotificationClient(base!, apiKey: 'wrong-wrong-wrong').listChannels(),
          throwsA(isA<NotificationApiException>().having((e) => e.status, 'status', 401)));
    });

    test('live() pushes changes over WebSocket', () async {
      final ch = uniq();
      await admin.notify(channel: ch, title: 'Before', body: 'x', format: 'text');
      final results = StreamIterator(reader.sync([ch]).live());
      expect(await results.moveNext(), isTrue);
      expect(results.current.notifications.map((n) => n.title), ['Before']);

      final n = await admin.notify(channel: ch, title: 'Live!', body: 'y', format: 'text');
      expect(await results.moveNext(), isTrue);
      expect(results.current.added.map((x) => x.id), [n.id]);

      await admin.deleteNotification(ch, n.id);
      expect(await results.moveNext(), isTrue);
      expect(results.current.removed, [n.id]);
      await results.cancel();
    });

    test('watch() emits and stops on cancel', () async {
      final ch = uniq();
      await admin.notify(channel: ch, title: 'Watched', body: 'x', format: 'text');
      final first = await reader.sync([ch]).watch().first;
      expect(first.notifications.single.title, 'Watched');
    });

    test('private channels and scoped keys', () async {
      final prefix = uniq();
      final ch = '$prefix-a';
      final created = await admin.createChannel(ch, visibility: ChannelVisibility.private);
      expect(created.visibility, ChannelVisibility.private);
      await admin.notify(channel: ch, title: 'Secret', body: 'x', format: 'text');

      final anon = reader.sync([ch]);
      var r = await anon.sync();
      expect(r.notifications, isEmpty);
      expect(r.missing, [ch]);

      final key = await admin.createKey(name: 'dart e2e', scopes: [KeyScope.read], channels: ['$prefix-*']);
      expect(key.token, startsWith('nmk_'));
      final keyed = NotificationClient(base!, apiKey: key.token);
      expect((await keyed.session())['scopes'], ['read']);
      final sync = keyed.sync([ch]);
      expect((await sync.sync()).notifications.map((n) => n.title), ['Secret']);
      await expectLater(
          keyed.notify(channel: ch, title: 't', body: 'b'),
          throwsA(isA<NotificationApiException>()
              .having((e) => e.code, 'code', 'FORBIDDEN')
              .having((e) => e.status, 'status', 403)));

      // Live over WebSocket with the key in the query string; revoking the key closes it.
      final live = StreamIterator(keyed.sync([ch]).live());
      expect(await live.moveNext(), isTrue);
      expect(live.current.notifications.map((n) => n.title), ['Secret']);

      await admin.setChannelVisibility(ch, ChannelVisibility.public);
      expect((await anon.sync()).notifications, hasLength(1));
      await admin.setChannelVisibility(ch, ChannelVisibility.private);
      r = await anon.sync();
      expect(r.notifications, isEmpty);
      expect(r.removed, hasLength(1));

      expect((await admin.listKeys()).any((k) => k.id == key.key.id), isTrue);
      expect((await admin.revokeKey(key.key.id)).isRevoked, isTrue);
      await expectLater(
          live.moveNext(), throwsA(isA<NotificationApiException>().having((e) => e.code, 'code', 'UNAUTHORIZED')));
      await expectLater(sync.sync(), throwsA(isA<NotificationApiException>().having((e) => e.status, 'status', 401)));
    });

    test('templates, scheduling and device registration', () async {
      final tpl = uniq();
      final ch = uniq();
      final t =
          await admin.putTemplate(tpl, title: 'Order {{orderId}} shipped', body: 'Hi {{name|there}}', format: 'text');
      expect((t['variables'] as List).map((v) => v['name']), ['name', 'orderId']);
      final n = await admin.notify(channel: ch, template: tpl, vars: {'orderId': 42});
      expect(n.title, 'Order 42 shipped');
      expect(n.bodyText, 'Hi there');
      await expectLater(admin.notify(channel: ch, template: tpl),
          throwsA(isA<NotificationApiException>().having((e) => e.details.first['path'], 'path', 'vars.orderId')));

      final once = await admin.schedule(
          channel: ch,
          title: 'Later',
          body: 'x',
          format: 'text',
          sendAt: DateTime.now().add(const Duration(seconds: 2)));
      expect(once.repeat, isNull);
      final weekly = await admin.schedule(
        channel: ch,
        template: tpl,
        vars: {'orderId': 7},
        sendAt: DateTime.now().add(const Duration(days: 1)),
        repeat: const Repeat(every: 'week', timezone: 'Europe/Stockholm', count: 3),
      );
      expect(weekly.title, 'Order 7 shipped');
      expect(weekly.repeat!.count, 3);
      expect((await admin.listScheduled()).any((s) => s.id == weekly.id), isTrue);
      await admin.cancelScheduled(weekly.id);
      await expectLater(admin.getScheduled(weekly.id),
          throwsA(isA<NotificationApiException>().having((e) => e.status, 'status', 404)));

      final sync = reader.sync([ch]);
      var titles = <String>[];
      for (var i = 0; i < 20 && !titles.contains('Later'); i++) {
        await Future<void>.delayed(const Duration(milliseconds: 500));
        titles = (await sync.sync()).notifications.map((x) => x.title).toList();
      }
      expect(titles, contains('Later'));
      await admin.deleteTemplate(tpl);

      final token = 'e2e${'x' * 40}:APA91b${'y' * 100}';
      final reg = await admin.registerDevice(token, [uniq()], platform: DevicePlatform.android);
      expect(reg.id, startsWith('ps_'));
      expect(await admin.unregisterDevice(token), isTrue);
    });

    test('delivery reports and webhooks', () async {
      final ch = uniq();
      final n = await admin.notify(channel: ch, title: 'Report', body: 'Body', format: 'text');
      await reader.reportOpened(ch, n.id);
      await reader.reportOpened(ch, n.id, source: OpenSource.fcm);
      final report = await admin.getDelivery(ch, n.id);
      expect(report.totals.opened, 2);
      expect(report.fcm.opened, 1);

      final hook = await admin
          .createWebhook(name: 'dart', kind: WebhookKind.json, url: 'https://hooks.example.org/dart', channels: [ch]);
      expect(hook.secret, startsWith('whsec_'));
      final updated = await admin.updateWebhook(hook.id, types: [NotificationType.error], rotateSecret: true);
      expect(updated.types, [NotificationType.error]);
      expect(updated.secret, isNot(hook.secret));
      expect((await admin.updateWebhook(hook.id, allTypes: true)).types, isNull);
      expect((await admin.listWebhooks()).any((w) => w.id == hook.id), isTrue);
      expect((await admin.testWebhook(hook.id)).delivered, isA<bool>());
      await admin.deleteWebhook(hook.id);
      await expectLater(
          admin.getWebhook(hook.id), throwsA(isA<NotificationApiException>().having((e) => e.status, 'status', 404)));
    });
  }, skip: base == null ? 'NM_BASE_URL not set' : false);

  test('verifyWebhook checks the signature and the age', () {
    const body = '{"event":"webhook.test","webhookId":"wh_1"}';
    const sig = 'v1=1cd7bd9cb356ca83c08e98a2ff35196fc27ee87515a54432941cf5c4f20e461f';
    expect(verifyWebhook('whsec_test-secret', body, '1700000000', sig, tolerance: Duration.zero), isTrue);
    expect(verifyWebhook('whsec_test-secret', '$body ', '1700000000', sig, tolerance: Duration.zero), isFalse);
    expect(verifyWebhook('whsec_other', body, '1700000000', sig, tolerance: Duration.zero), isFalse);
    expect(verifyWebhook('whsec_test-secret', body, '1700000000', sig), isFalse);
  });
}
