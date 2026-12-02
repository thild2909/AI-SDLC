<?php

/** @var App\Routing\Router $router */

use App\Http\Controllers\FeedController;

$router->get('/feed', [FeedController::class, 'feed']);
$router->get('/sitemap.xml', [FeedController::class, 'sitemap']);
