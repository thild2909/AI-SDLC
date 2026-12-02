<?php

namespace App\Database;

class QueryException extends \RuntimeException
{
    /** @param list<mixed> $bindings */
    public function __construct(public readonly string $sql, public readonly array $bindings, \PDOException $previous)
    {
        parent::__construct($previous->getMessage() . ' (SQL: ' . $sql . ')', 0, $previous);
    }
}
