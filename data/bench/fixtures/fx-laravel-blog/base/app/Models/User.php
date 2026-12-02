<?php

namespace App\Models;

use App\Database\Model;

/**
 * @property int $id
 * @property string $name
 * @property string $email
 * @property string $role reader | author | editor
 */
class User extends Model
{
    protected static string $table = 'users';

    public function isEditor(): bool
    {
        return $this->role === 'editor';
    }

    public function canWrite(): bool
    {
        return in_array($this->role, ['author', 'editor'], true);
    }
}
