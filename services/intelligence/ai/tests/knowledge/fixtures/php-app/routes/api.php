<?php

use App\Http\Controllers\UserController;
use App\Http\Controllers\OrderController;
use Illuminate\Support\Facades\Route;

Route::get('/users', [UserController::class, 'index']);
Route::get('/users/{id}', [UserController::class, 'show']);
// Route::get('/commented', [UserController::class, 'index']);

Route::prefix('admin')->group(function () {
    Route::post('/users/{id}/ban', [UserController::class, 'ban']);
});

Route::apiResource('orders', OrderController::class);
