.PHONY: test backend vet test-race

test:
	node --test tests/*.test.mjs
	cd backend && GOWORK=off go test ./...

vet:
	cd backend && GOWORK=off go vet ./...

test-race:
	cd backend && GOWORK=off go test -race ./...

backend:
	cd backend && GOWORK=off go run .
