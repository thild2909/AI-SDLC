<?php

namespace App\Support;

use App\Exceptions\AuthorizationException;
use App\Models\User;

/**
 * Policy resolution: ability $ability on a model instance or class resolves to
 * App\Policies\<ModelBasename>Policy::$ability(User $user[, $model]). Guests are always denied.
 */
final class Gate
{
    public static function allows(string $ability, object|string $target, ?User $user = null): bool
    {
        $user ??= auth_user();
        if ($user === null) {
            return false;
        }
        $class = is_object($target) ? $target::class : $target;
        $policy = 'App\\Policies\\' . substr(strrchr('\\' . $class, '\\'), 1) . 'Policy';
        if (!class_exists($policy) || !method_exists($policy, $ability)) {
            return false;
        }
        $args = is_object($target) ? [$user, $target] : [$user];
        return (bool) (new $policy())->{$ability}(...$args);
    }

    public static function authorize(string $ability, object|string $target, ?User $user = null): void
    {
        if (!self::allows($ability, $target, $user)) {
            throw new AuthorizationException();
        }
    }
}
