<?php

const MAX_CENTS = 100;

function money_format_cents(int $v): string
{
    return number_format($v / MAX_CENTS, 2);
}
