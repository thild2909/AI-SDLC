<?php

namespace App\Http;

use App\Models\User;
use App\Validation\Validator;

final class Request
{
    /** @var array<string, string> */
    private array $routeParams = [];
    private User|false|null $user = null;

    /**
     * @param array<string, mixed> $query
     * @param array<string, mixed> $input
     * @param array<string, string> $headers
     */
    public function __construct(
        private string $method,
        private string $path,
        private array $query,
        private array $input,
        private array $headers,
        private Session $session,
    ) {
        $this->method = strtoupper($this->method);
        if ($this->method === 'POST' && isset($this->input['_method'])) {
            $spoofed = strtoupper((string) $this->input['_method']);
            if (in_array($spoofed, ['PUT', 'PATCH', 'DELETE'], true)) {
                $this->method = $spoofed;
            }
        }
        $this->path = '/' . trim($this->path, '/');
        $this->headers = array_change_key_case($this->headers, CASE_LOWER);
    }

    /** @param array<string, mixed> $params query parameters for GET, form input otherwise */
    public static function create(string $method, string $uri, array $params = [], array $headers = [], ?Session $session = null): self
    {
        $parts = parse_url($uri);
        $query = [];
        parse_str($parts['query'] ?? '', $query);
        $isGet = in_array(strtoupper($method), ['GET', 'HEAD'], true);
        return new self($method, $parts['path'] ?? '/', $isGet ? $params + $query : $query, $isGet ? [] : $params,
            $headers, $session ?? new Session());
    }

    public function method(): string
    {
        return $this->method;
    }

    public function path(): string
    {
        return $this->path;
    }

    public function fullUrl(): string
    {
        return $this->path . ($this->query ? '?' . http_build_query($this->query) : '');
    }

    public function input(string $key, mixed $default = null): mixed
    {
        return $this->input[$key] ?? $this->query[$key] ?? $default;
    }

    public function query(string $key, mixed $default = null): mixed
    {
        return $this->query[$key] ?? $default;
    }

    /** @return array<string, mixed> */
    public function all(): array
    {
        return $this->input + $this->query;
    }

    /** @param list<string> $keys */
    public function except(array $keys): array
    {
        return array_diff_key($this->all(), array_flip($keys));
    }

    public function has(string $key): bool
    {
        return array_key_exists($key, $this->all());
    }

    public function header(string $name): ?string
    {
        return $this->headers[strtolower($name)] ?? null;
    }

    public function wantsJson(): bool
    {
        return str_contains((string) $this->header('Accept'), 'json');
    }

    public function session(): Session
    {
        return $this->session;
    }

    public function user(): ?User
    {
        if ($this->user === null) {
            $id = $this->session->get('user_id');
            $this->user = $id !== null ? (User::find($id) ?? false) : false;
        }
        return $this->user ?: null;
    }

    /** @param array<string, string> $params */
    public function setRouteParams(array $params): void
    {
        $this->routeParams = $params;
    }

    public function route(string $name, ?string $default = null): ?string
    {
        return $this->routeParams[$name] ?? $default;
    }

    /**
     * @param array<string, string|list<string>> $rules
     * @return array<string, mixed> the validated subset of the input
     */
    public function validate(array $rules): array
    {
        return Validator::make($this->all(), $rules)->validate();
    }

    /** Builds a request from PHP superglobals (public/index.php). */
    public static function capture(Session $session): self
    {
        $headers = [];
        foreach ($_SERVER as $k => $v) {
            if (str_starts_with($k, 'HTTP_')) {
                $headers[str_replace('_', '-', substr($k, 5))] = (string) $v;
            }
        }
        return new self($_SERVER['REQUEST_METHOD'] ?? 'GET', parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?: '/',
            $_GET, $_POST, $headers, $session);
    }
}
