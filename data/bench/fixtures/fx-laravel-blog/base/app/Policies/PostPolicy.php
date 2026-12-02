<?php

namespace App\Policies;

use App\Models\Post;
use App\Models\User;

final class PostPolicy
{
    public function create(User $user): bool
    {
        return $user->canWrite();
    }

    public function update(User $user, Post $post): bool
    {
        return $user->isEditor() || ($user->canWrite() && $post->user_id === $user->id);
    }

    public function delete(User $user, Post $post): bool
    {
        return $user->isEditor();
    }
}
