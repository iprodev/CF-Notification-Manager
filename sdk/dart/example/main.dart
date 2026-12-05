// dart run example/main.dart https://your-worker.workers.dev my-shop server-alerts
import 'package:cf_notifications/cf_notifications.dart';

Future<void> main(List<String> args) async {
  if (args.length < 2) {
    print('usage: dart run example/main.dart <base-url> <channel> [channel…]');
    return;
  }
  final client = NotificationClient(args.first);
  final sync = client.sync(args.sublist(1));
  await for (final result in sync.watch()) {
    for (final n in result.added) {
      print('[${n.type.name}] ${n.channel}: ${n.title} — ${n.bodyText}');
    }
    for (final id in result.removed) {
      print('(removed $id)');
    }
  }
}
