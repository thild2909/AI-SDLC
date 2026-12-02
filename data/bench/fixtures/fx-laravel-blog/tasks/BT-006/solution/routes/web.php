<?php

/** @var App\Routing\Router $router */

use App\Http\Controllers\Admin;
use App\Http\Controllers\AssetController;
use App\Http\Controllers\CommentController;
use App\Http\Controllers\PostController;

$router->get('/', [PostController::class, 'index'])->name('home');

$router->group(['middleware' => 'auth'], function ($router): void {
    $router->get('/posts/create', [PostController::class, 'create']);
    $router->post('/posts', [PostController::class, 'store']);
    $router->get('/posts/{slug}/edit', [PostController::class, 'edit']);
    $router->put('/posts/{slug}', [PostController::class, 'update']);
    $router->delete('/posts/{slug}', [PostController::class, 'destroy']);
});

$router->get('/posts/{slug}', [PostController::class, 'show'])->name('posts.show');
$router->post('/posts/{slug}/comments', [CommentController::class, 'store']);

$router->group(['prefix' => 'admin', 'middleware' => ['auth', 'role:editor']], function ($router): void {
    $router->get('/posts', [Admin\PostController::class, 'index']);
});

$router->get('/css/{file}', [AssetController::class, 'css']);
$router->get('/js/{file}', [AssetController::class, 'js']);

require __DIR__ . '/feed.php';

// comment moderation (authorization: CommentPolicy@moderate)
$router->group(['prefix' => 'admin', 'middleware' => 'auth'], function ($router): void {
    $router->get('/comments', [Admin\CommentController::class, 'index']);
    $router->post('/comments/{id}/approve', [Admin\CommentController::class, 'approve']);
    $router->post('/comments/{id}/reject', [Admin\CommentController::class, 'reject']);
});
