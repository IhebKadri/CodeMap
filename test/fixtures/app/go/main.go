package main

import (
	"fmt"
	"example.com/demo/util"
)

type Server struct{}

func (s *Server) Serve() { fmt.Println(util.Greet("x")) }
func main() { s := &Server{}; s.Serve() }
