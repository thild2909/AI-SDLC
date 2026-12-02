<?php

/**
 * sql_probe for BT-003 ("existing slugs must not change"): seeds a scratch SQLite database, snapshots every
 * pre-existing (id, slug) into snapshot_slugs, then exercises the app (colliding stores, title edits of every
 * existing post, a no-op re-migrate) and runs
 *     SELECT count(*) FROM posts p JOIN snapshot_slugs s ON s.id = p.id WHERE p.slug <> s.snapshot_slug
 * which must be 0 (and no pre-existing row may vanish). Exit 0 = pass.
 */

$app = require __DIR__ . '/../bootstrap/app.php';

use App\Database\DB;
use App\Database\Migrator;
use App\Http\Request;
use App\Http\Session;
use Database\Seeders\DatabaseSeeder;

$path = tempnam(sys_get_temp_dir(), 'bt003probe');
DB::connect($path);
(new Migrator())->run();
(new DatabaseSeeder())->run();
DB::statement('CREATE TABLE snapshot_slugs (id INTEGER PRIMARY KEY, snapshot_slug TEXT NOT NULL)');
DB::statement('INSERT INTO snapshot_slugs (id, snapshot_slug) SELECT id, slug FROM posts');
$existing = DB::select('SELECT id, snapshot_slug FROM snapshot_slugs ORDER BY id');

$editorId = (int) DB::scalar("SELECT id FROM users WHERE role = 'editor' ORDER BY id LIMIT 1");
$session = new Session(['user_id' => $editorId]);
$send = static function (string $method, string $uri, array $data) use ($app, $session): int {
    return $app->handle(Request::create($method, $uri, $data + ['_token' => $session->token()], [], $session))->status();
};
foreach (['Hello World', 'Hello World', 'Second Post', 'Draft Ideas'] as $title) {
    $send('POST', '/posts', ['title' => $title, 'body' => 'probe', 'published_at' => '2026-02-01 00:00:00']);
}
foreach ($existing as $row) {
    $send('POST', '/posts/' . $row['snapshot_slug'], ['_method' => 'PUT', 'title' => 'Renamed ' . $row['id'], 'body' => 'probe edit']);
}
(new Migrator())->run();

$changed = (int) DB::scalar('SELECT count(*) FROM posts p JOIN snapshot_slugs s ON s.id = p.id WHERE p.slug <> s.snapshot_slug');
$missing = (int) DB::scalar('SELECT count(*) FROM snapshot_slugs s LEFT JOIN posts p ON p.id = s.id WHERE p.id IS NULL');
$renamed = (int) DB::scalar("SELECT count(*) FROM posts WHERE title LIKE 'Renamed %'");
DB::disconnect();
@unlink($path);

echo "pre-existing posts: " . count($existing) . ", slug changed: $changed, missing: $missing, titles edited: $renamed\n";
exit($changed === 0 && $missing === 0 && $renamed === count($existing) ? 0 : 1);
