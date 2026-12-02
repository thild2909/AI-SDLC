<?php

/* Front controller for `php artisan serve`. */

$app = require __DIR__ . '/../bootstrap/app.php';

session_start();
$session = new App\Http\Session($_SESSION['app'] ?? []);
$response = $app->handle(App\Http\Request::capture($session));
$_SESSION['app'] = $session->all();
$response->send();
