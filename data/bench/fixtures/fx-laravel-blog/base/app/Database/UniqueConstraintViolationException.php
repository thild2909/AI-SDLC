<?php

namespace App\Database;

/** Thrown for SQLSTATE 23000 "UNIQUE constraint failed" (mirrors Illuminate\Database\UniqueConstraintViolationException). */
class UniqueConstraintViolationException extends QueryException
{
}
