<?php

namespace App\Exceptions;

use App\Foundation\Application;
use App\Http\RedirectResponse;
use App\Http\Request;
use App\Http\Response;
use App\Validation\ValidationException;

/** Turns exceptions into responses (403 / 404 / 419 / 302-with-errors / 500). */
final class Handler
{
    public static function render(\Throwable $e, Request $request, Application $app): Response
    {
        if ($e instanceof ValidationException) {
            if ($request->wantsJson()) {
                return Response::json(['message' => $e->getMessage(), 'errors' => $e->errors], 422);
            }
            $request->session()->flash('errors', $e->errors);
            $request->session()->flash('_old_input', $request->except(['_token', '_method', 'password']));
            return new RedirectResponse($request->header('Referer') ?? '/');
        }
        [$status, $message] = match (true) {
            $e instanceof HttpException => [$e->status, $e->getMessage() ?: self::reason($e->status)],
            $e instanceof AuthorizationException => [403, $e->getMessage()],
            $e instanceof ModelNotFoundException => [404, 'Not Found'],
            $e instanceof TokenMismatchException => [419, 'Page Expired'],
            default => [500, 'Server Error'],
        };
        if ($status === 500) {
            $app->lastException = $e;
            if (getenv('APP_DEBUG')) {
                $message .= ': ' . get_class($e) . ': ' . $e->getMessage();
            }
        }
        if ($request->wantsJson()) {
            return Response::json(['message' => $message], $status);
        }
        return new Response(view_html('errors.status', ['status' => $status, 'message' => $message]), $status);
    }

    private static function reason(int $status): string
    {
        return [400 => 'Bad Request', 403 => 'Forbidden', 404 => 'Not Found', 405 => 'Method Not Allowed',
            419 => 'Page Expired'][$status] ?? 'Error';
    }
}
