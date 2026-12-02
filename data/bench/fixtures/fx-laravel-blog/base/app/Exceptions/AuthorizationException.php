<?php

namespace App\Exceptions;

class AuthorizationException extends \RuntimeException
{
    public function __construct(string $message = 'This action is unauthorized.')
    {
        parent::__construct($message);
    }
}
