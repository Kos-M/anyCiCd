#!/bin/bash
set -Eeuo pipefail
trap earlyExit SIGINT SIGTERM
trap 'catch $? $LINENO' ERR
DISCORD_WEBHOOK_URL =  'https://discordapp.com/api/webhooks/00000000000000000000000/???????????????????????????'

function earlyExit(){
    trap - SIGINT SIGTERM # clear the trap
    kill -- -$$ # Sends SIGTERM to child/sub processes
    exit
}

catch() {
  if [ "$1" != "0" ]; then
    # error handling goes here
    echo  "Line: $(caller) failed command:  ${BASH_COMMAND} "
    earlyExit
  fi
}
function log(){
    CONTENT=$(jq --null-input \
    --arg content "$1" \
    '{"content": $content}')

    curl -X POST "$DISCORD_WEBHOOK_URL"  \
    --header 'Accept: */*' \
    --header 'User-Agent: Thunder Client (https://www.thunderclient.com)' \
    --header 'Content-Type: application/json' \
    -d "${CONTENT}"
}

DATA_FILE="$ANYCICD_PAYLOAD_FILE"
REPO_NAME=$( jq -r '.repository.name' "$DATA_FILE" )
COMMIT_MSG=$( jq -r '.head_commit.message' "$DATA_FILE" )


# Enter your deploy logic here 
# with known $REPO_NAME $COMMIT_MSG and all available info inside $DATA_FILE
# The payload holds text anyone can write (commit messages, issue titles). Never pass it to eval or sh -c.
# in case jq is missing ( Ubuntu ) : apt install jq
