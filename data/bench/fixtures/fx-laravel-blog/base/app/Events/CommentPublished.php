<?php

namespace App\Events;

use App\Models\Comment;
use App\Support\Dispatchable;

/** A comment became visible on its post (notifies the post author, refreshes caches, ...). */
final class CommentPublished
{
    use Dispatchable;

    public function __construct(public readonly Comment $comment)
    {
    }
}
