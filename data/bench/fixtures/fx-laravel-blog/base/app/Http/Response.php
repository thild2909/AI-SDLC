<?php

namespace App\Http;

class Response
{
    /** @var array<string, string> */
    protected array $headers = [];

    /** @param array<string, string> $headers */
    public function __construct(protected string $content = '', protected int $status = 200, array $headers = [])
    {
        $this->headers = ['Content-Type' => 'text/html; charset=UTF-8'];
        foreach ($headers as $k => $v) {
            $this->header($k, $v);
        }
    }

    public static function json(mixed $data, int $status = 200): self
    {
        return new self((string) json_encode($data, JSON_UNESCAPED_SLASHES), $status, ['Content-Type' => 'application/json']);
    }

    public function status(): int
    {
        return $this->status;
    }

    public function content(): string
    {
        return $this->content;
    }

    public function header(string $name, string $value): static
    {
        foreach (array_keys($this->headers) as $existing) {
            if (strcasecmp($existing, $name) === 0) {
                unset($this->headers[$existing]);
            }
        }
        $this->headers[$name] = $value;
        return $this;
    }

    public function getHeader(string $name): ?string
    {
        foreach ($this->headers as $k => $v) {
            if (strcasecmp($k, $name) === 0) {
                return $v;
            }
        }
        return null;
    }

    /** @return array<string, string> */
    public function headers(): array
    {
        return $this->headers;
    }

    /** Flash a value into the session of the current request (redirect()->with(...)). */
    public function with(string $key, mixed $value): static
    {
        app()->request()?->session()->flash($key, $value);
        return $this;
    }

    public function send(): void
    {
        http_response_code($this->status);
        foreach ($this->headers as $k => $v) {
            header("$k: $v");
        }
        echo $this->content;
    }
}
