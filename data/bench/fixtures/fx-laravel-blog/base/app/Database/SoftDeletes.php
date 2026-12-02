<?php

namespace App\Database;

/**
 * `use SoftDeletes;` on a model (whose table has a nullable deleted_at column): delete() sets deleted_at, queries
 * exclude trashed rows unless ->withTrashed() / ->onlyTrashed(); restore() and forceDelete() are available.
 * The behaviour lives in Model / Builder, which check for this trait.
 */
trait SoftDeletes
{
}
