<?php

namespace App\Http\Middleware;

use App\Exceptions\AuthorizationException;
use App\Http\Request;
use App\Http\Response;

/** ->middleware('role:editor') — the signed-in user must have one of the listed roles. */
final class RequireRole
{
    public function handle(Request $request, \Closure $next, string ...$roles): Response
    {
        $user = $request->user();
        if ($user === null || !in_array($user->role, $roles, true)) {
            throw new AuthorizationException();
        }
        return $next($request);
    }
}
