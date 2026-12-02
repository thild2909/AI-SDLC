<?php

use App\Foundation\Application;
use App\Http\RedirectResponse;
use App\Http\Response;
use App\Models\User;
use App\Support\Clock;
use App\Support\HtmlString;
use App\Support\View;

function app(): Application
{
    return Application::getInstance();
}

/** Escape for HTML output. HtmlString instances (already-safe markup) are returned unchanged. */
function e(mixed $value): string
{
    if ($value instanceof HtmlString) {
        return $value->toHtml();
    }
    return htmlspecialchars((string) ($value ?? ''), ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
}

/** @param array<string, mixed> $data */
function view(string $name, array $data = [], int $status = 200): Response
{
    return new Response(View::render($name, $data), $status);
}

/** @param array<string, mixed> $data */
function view_html(string $name, array $data = []): string
{
    return View::render($name, $data);
}

/** @param array<string, mixed> $data */
function component(string $name, array $data = []): HtmlString
{
    return new HtmlString(View::render('components.' . $name, $data));
}

function redirect(string $to, int $status = 302): RedirectResponse
{
    return new RedirectResponse($to, $status);
}

function back(): RedirectResponse
{
    return new RedirectResponse(app()->request()?->header('Referer') ?? '/');
}

function abort(int $status, string $message = ''): never
{
    throw new App\Exceptions\HttpException($status, $message);
}

function session(string $key, mixed $default = null): mixed
{
    return app()->request()?->session()->get($key, $default) ?? $default;
}

function old(string $key, mixed $default = null): mixed
{
    $old = session('_old_input', []);
    return is_array($old) && array_key_exists($key, $old) ? $old[$key] : $default;
}

function csrf_token(): string
{
    return app()->request()?->session()->token() ?? '';
}

function csrf_field(): HtmlString
{
    return new HtmlString('<input type="hidden" name="_token" value="' . e(csrf_token()) . '">');
}

function method_field(string $method): HtmlString
{
    return new HtmlString('<input type="hidden" name="_method" value="' . e(strtoupper($method)) . '">');
}

function auth_user(): ?User
{
    return app()->request()?->user();
}

/** Current UTC time as 'Y-m-d H:i:s' (the storage format of every timestamp column). */
function now(int $offsetSeconds = 0): string
{
    return gmdate('Y-m-d H:i:s', Clock::timestamp() + $offsetSeconds);
}
