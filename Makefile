.PHONY: test backend vet

test:
	node --test tests/*.test.mjs

vet:
	cd backend && GOWORK=off go vet ./...

backend:
	cd backend && GOWORK=off go run .
