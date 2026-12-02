<?php

namespace App\Http;

class RedirectResponse extends Response
{
    public function __construct(string $location, int $status = 302)
    {
        parent::__construct('', $status, ['Location' => $location]);
    }

    public function targetUrl(): string
    {
        return (string) $this->getHeader('Location');
    }
}
