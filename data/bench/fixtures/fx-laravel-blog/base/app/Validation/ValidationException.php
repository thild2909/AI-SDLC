<?php

namespace App\Validation;

class ValidationException extends \RuntimeException
{
    /** @param array<string, list<string>> $errors */
    public function __construct(public readonly array $errors)
    {
        parent::__construct('The given data was invalid.');
    }

    /** @param array<string, string|list<string>> $messages */
    public static function withMessages(array $messages): self
    {
        return new self(array_map(static fn ($m) => (array) $m, $messages));
    }
}
