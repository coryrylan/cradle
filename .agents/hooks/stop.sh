#!/usr/bin/env bash

if mise exec -- pnpm run format:fix && mise exec -- pnpm run ci; then
  echo "all checks pass"
else
  exit 2
fi
