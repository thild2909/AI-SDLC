<?php

namespace App\Http\Middleware;

use App\Exceptions\TokenMismatchException;
use App\Http\Request;
use App\Http\Response;

/** Every state-changing request must carry the session's CSRF token (_token field or X-CSRF-TOKEN header). */
final class VerifyCsrfToken
{
    public function handle(Request $request, \Closure $next): Response
    {
        if (!in_array($request->method(), ['GET', 'HEAD', 'OPTIONS'], true)) {
            $token = $request->input('_token') ?? $request->header('X-CSRF-TOKEN');
            if (!is_string($token) || !hash_equals($request->session()->token(), $token)) {
                throw new TokenMismatchException('CSRF token mismatch.');
            }
        }
        return $next($request);
    }
}
