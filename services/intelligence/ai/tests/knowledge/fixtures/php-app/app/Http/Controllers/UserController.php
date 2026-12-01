<?php

namespace App\Http\Controllers;

use App\Models\User;
use Illuminate\Http\{Request, JsonResponse as Json};

final class UserController extends Controller
{
    public function index(Request $request): Json
    {
        return response()->json(User::all());
    }

    public function show(string $id)
    {
        $closure = function () use ($id) { return $id; };
        return User::findOrFail($closure());
    }

    public static function ban($id) {}
}
