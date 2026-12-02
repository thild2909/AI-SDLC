<?php

namespace App\Models;

use App\Database\Model;

/**
 * @property int $id
 * @property int $post_id
 * @property string $author_name
 * @property string $author_email
 * @property string $body
 * @property string $status pending | approved | rejected
 */
class Comment extends Model
{
    public const PENDING = 'pending';
    public const APPROVED = 'approved';
    public const REJECTED = 'rejected';

    protected static string $table = 'comments';

    protected static function booted(): void
    {
        static::saving(function (Comment $comment): void {
            $comment->status ??= self::PENDING;
            if (!in_array($comment->status, [self::PENDING, self::APPROVED, self::REJECTED], true)) {
                throw new \InvalidArgumentException("Invalid comment status [{$comment->status}]");
            }
        });
    }

    public function post(): ?Post
    {
        return Post::find($this->post_id);
    }

    /** An email is trusted once one of its comments has been approved. */
    public static function emailIsTrusted(string $email): bool
    {
        return static::query()->where('author_email', strtolower($email))->where('status', self::APPROVED)->exists();
    }
}
