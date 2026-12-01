<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Factories\HasFactory;

/**
 * class NotAClass in a docblock
 */
class User extends Model
{
    use HasFactory;

    protected $fillable = ['name', 'email'];

    public function orders()
    {
        return $this->hasMany(Order::class);
    }

    protected function secret(): string
    {
        $s = "function fake() {}";
        return $s;
    }
}
