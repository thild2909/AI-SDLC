<?php

namespace App\Support;

/** Already-safe HTML: e() returns it unchanged (like Illuminate\Support\HtmlString). */
final class HtmlString implements \Stringable
{
    public function __construct(private readonly string $html)
    {
    }

    public function toHtml(): string
    {
        return $this->html;
    }

    public function __toString(): string
    {
        return $this->html;
    }
}
