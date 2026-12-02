<?php

/**
 * Worker for the concurrency test: php store_post.php <db path> <go file> <user id> <title>
 * Waits until <go file> exists, then POSTs /posts through the HTTP kernel and prints {"status": ..., ...}.
 */

$app = require __DIR__ . '/../../../bootstrap/app.php';

[, $db, $go, $userId, $title] = $argv;
App\Database\DB::connect($db);
$session = new App\Http\Session(['user_id' => (int) $userId]);
$deadline = microtime(true) + 20;
while (!is_file($go) && microtime(true) < $deadline) {
    usleep(1000);
}
$response = $app->handle(App\Http\Request::create('POST', '/posts', [
    'title' => $title,
    'body' => 'written concurrently',
    'published_at' => '2026-01-01 00:00:00',
    '_token' => $session->token(),
], [], $session));
echo json_encode([
    'status' => $response->status(),
    'location' => $response->getHeader('Location'),
    'error' => $app->lastException?->getMessage(),
]);
