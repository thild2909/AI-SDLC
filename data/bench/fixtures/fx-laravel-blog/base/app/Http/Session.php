<?php

namespace App\Http;

/** Array-backed session with Laravel-style flash data (available for exactly the next request). */
final class Session
{
    /** @param array<string, mixed> $data */
    public function __construct(private array $data = [])
    {
        $this->data['_token'] ??= bin2hex(random_bytes(20));
        $this->data['_flash.new'] ??= [];
        $this->data['_flash.old'] ??= [];
    }

    public function token(): string
    {
        return $this->data['_token'];
    }

    public function get(string $key, mixed $default = null): mixed
    {
        return array_key_exists($key, $this->data) ? $this->data[$key] : $default;
    }

    public function has(string $key): bool
    {
        return array_key_exists($key, $this->data) && $this->data[$key] !== null;
    }

    public function put(string $key, mixed $value): void
    {
        $this->data[$key] = $value;
    }

    public function forget(string $key): void
    {
        unset($this->data[$key]);
    }

    public function flash(string $key, mixed $value): void
    {
        $this->data[$key] = $value;
        $this->data['_flash.new'][] = $key;
        $this->data['_flash.old'] = array_values(array_diff($this->data['_flash.old'], [$key]));
    }

    /** Called once at the end of every request: the previous request's flash data is removed, this request's becomes "old". */
    public function ageFlashData(): void
    {
        foreach ($this->data['_flash.old'] as $key) {
            unset($this->data[$key]);
        }
        $this->data['_flash.old'] = $this->data['_flash.new'];
        $this->data['_flash.new'] = [];
    }

    /** @return array<string, mixed> */
    public function all(): array
    {
        return $this->data;
    }
}
