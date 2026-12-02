<?php

namespace App\Policies;

use App\Models\User;

final class CommentPolicy
{
    public function moderate(User $user): bool
    {
        return $user->isEditor();
    }
}
